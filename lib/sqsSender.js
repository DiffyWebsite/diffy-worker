const { SQS } = require('@aws-sdk/client-sqs');
const { performance } = require('perf_hooks')
const logger = require('./logger')
const funcPerform = require('./funcPerform.js')

const maxAttempts = process.env.MAX_ATTEMPTS || 3
const QUEUE_WAIT_TIME_SECONDS = 20

class SqsSender {

  sqs = null
  debug = false
  local = false
  queueURL = ''

  constructor (debug, local, queueURL = '') {
    this.sqs = new SQS({
      region: process.env.APP_AWS_REGION || 'diffy',
    })
    this.maxAttempts = maxAttempts
    this.debug = debug
    this.local = local
    this.logger = logger
    this.queueURL = queueURL || this.buildQueueURL(process.env.JOB_QUEUE_NAME)
  }

  /**
   * Send to SQS attempts.
   *
   * @param result
   * @param timeExecuteStart
   * @return {Promise<unknown>}
   */
  async sendSQSAttempts (result, timeExecuteStart = 0) {
    result = this.attachTimeExecute(result, timeExecuteStart)
    if (Object.hasOwn(result, 'attempts')) {
      result.attempts = Number.parseInt(result.attempts) + 1

      this.logger.debug(`sendSQSAttempts ${result.attempts}`, { result })
    }

    const sqsParams = {
      MessageBody: JSON.stringify(result),
      QueueUrl: this.queueURL
    }

    return this.sendToSqs(sqsParams, 'Fail Send SQS Message to sendSQSAttempts')
  };

  /**
   * Send job to SQS.
   *
   * @param result
   * @param timeExecuteStart
   * @return {Promise<unknown>}
   */
  async sendSQSJob (data, timeExecuteStart = 0) {
    data = this.attachTimeExecute(data, timeExecuteStart)

    this.logger.debug('Sending job to SQS', { data })

    const sqsParams = {
      MessageBody: JSON.stringify(data),
      QueueUrl: this.queueURL
    }

    return this.sendToSqs(sqsParams, 'Fail Send SQS Message to sendSQSJob')
  };

  /**
   * Fetch a message from the job queue.
   *
   * @return {Promise<{message: unknown, queueURL: string}|null>}
   */
  async fetchSQSJob () {
    const message = await this.fetchMessageFromQueue(this.queueURL, QUEUE_WAIT_TIME_SECONDS)

    return message ? { message, queueURL: this.queueURL } : null
  };

  /**
   * Fetch one message from a queue.
   *
   * @param queueURL
   * @param waitTimeSeconds
   * @return {Promise<unknown|null>}
   */
  async fetchMessageFromQueue (queueURL, waitTimeSeconds) {
    const params = {
      MessageSystemAttributeNames: ['SentTimestamp', 'ApproximateFirstReceiveTimestamp'],
      MaxNumberOfMessages: 1,
      MessageAttributeNames: ['All'],
      QueueUrl: queueURL,
      VisibilityTimeout: 120,
      WaitTimeSeconds: waitTimeSeconds
    }

    const resp = await this.sqs.receiveMessage(params)
    return resp.Messages?.[0] || null
  }

  // Both timestamps come from SQS, so clock skew between servers cannot inflate the wait.
  // A retry sends a new message and carries the earlier attempts' wait in params.
  static recordQueueWait (params, attributes) {
    const sent = Number(attributes?.SentTimestamp)
    const received = Number(attributes?.ApproximateFirstReceiveTimestamp)
    if (!Number.isFinite(sent) || !Number.isFinite(received) || received < sent) {
      delete params.queueWaitMs
      return
    }

    params.queueWaitMs = (params.queueWaitMs ?? 0) + (received - sent)
  }

  /**
   * Delete a message in SQS.
   *
   * @param message
   * @param queueURL
   * @return {Promise<unknown>}
   */
  async deleteSQSMessage (message, queueURL = this.queueURL) {
    const deleteParams = {
      QueueUrl: queueURL,
      ReceiptHandle: message.ReceiptHandle
    }

    try {
      return await this.sqs.deleteMessage(deleteParams)
    } catch (error) {
      this.logger.error('Delete Error', { error })
    }
  };

  /**
   * Send results to SQS.
   *
   * @param result
   * @param timeExecuteStart
   * @return {Promise<unknown>}
   */
  async sendSQSResult (result, timeExecuteStart = 0) {
    result = this.attachTimeExecute(result, timeExecuteStart)

    logger.info('Sending result to SQS', {
      time_execute: result.params?.timeExecute,
      result: result.item_result
    })

    const sqsParams = {
      MessageBody: JSON.stringify(result),
      QueueUrl: 'https://sqs.' + process.env.APP_AWS_REGION + '.amazonaws.com/' + process.env.AWS_ACCOUNT_ID + '/' + process.env.RESULTS_QUEUE_NAME
    }

    return this.sendToSqs(sqsParams, 'Fail Send SQS Message to sendSQSResult')
  };

  /**
   * Resend to SQS.
   *
   * @param data
   * @param timeExecuteStart
   * @param error
   * @return {Promise<unknown>}
   */
  async resend (data, timeExecuteStart, error = '') {
    // The browser already handled the login retry. Requeuing can lock out the account.
    if (data.authFailed) {
      return this.prepareAndSendError(data, timeExecuteStart, data.err)
    }

    return (Object.hasOwn(data, 'attempts') && Number.parseInt(data.attempts) < this.maxAttempts) ?
      this.sendSQSAttempts(data, timeExecuteStart) :
      this.prepareAndSendError(data, timeExecuteStart, error)
  };

  /**
   * Prepare and send error after 3 attempts.
   *
   * @param data
   * @param timeExecuteStart
   * @param error
   * @return {Promise<unknown>}
   */
  async prepareAndSendError(data, timeExecuteStart, error) {
    const result = await funcPerform.saveError(data, data.params, (error && Object.hasOwn(error, 'message')) ? error.message : error.toString())

    this.logger.debug('prepareAndSendError', { params: data.params, result })

    return this.sendSQSResult(result, timeExecuteStart)
  }

  /**
   * Send data to sqs.
   *
   * @param sqsParams
   * @param errorMessage
   * @return {Promise<unknown>}
   */
  async sendToSqs (sqsParams, errorMessage) {
    return new Promise((resolve, reject) => {
      if (this.local) {
        this.logger.debug('SQS Params', { sqsParams });
      } else {
        this.sqs.sendMessage(sqsParams, (err, data) => {
          if (err) {
            this.logger.error(errorMessage, { error: err })
            reject(err.message)
          } else {
            resolve(data)
          }
        })
      }
    })
  }

  /**
   * Attach timeExecution to result.
   *
   * @param result
   * @param timeExecuteStart
   * @return {*}
   */
  attachTimeExecute (result, timeExecuteStart) {
    const timeExecuteEnd = performance.now()
    const timeExecute = Math.round((timeExecuteEnd - timeExecuteStart) / 1000)
    if (Object.hasOwn(result.params, 'timeExecute')) {
      result.params.timeExecute = Number.parseInt(result.params.timeExecute) + timeExecute
    } else {
      result.params.timeExecute = timeExecute
    }
    return result
  }

  /**
   * Build an SQS queue URL from a queue name.
   *
   * @param queueName
   * @return {string}
   */
  buildQueueURL (queueName) {
    return `https://sqs.${process.env.APP_AWS_REGION}.amazonaws.com/${process.env.AWS_ACCOUNT_ID}/${queueName}`
  }

  shutdown () {
    this.sqs = null
  }

}

module.exports = { SqsSender, maxAttempts }
