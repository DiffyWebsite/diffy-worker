This is the code of the screenshot worker that runs on production for Diffy (https://diffy.website).

By open sourcing it we allow local development integrations (i.e. DDEV, Lando).

To start container (default platform is needed if you are on M1 processor)

```shell
docker compose -f docker-compose.yml up
```

Login to container

```shell
docker compose -f docker-compose.yml exec diffy bash
```

To start an app with a test job
```shell
node --env-file=.env index.js --file=test_jobs/screenshot1.json
```

To start an app with a test job in the debug mode
```shell
node --inspect-brk=0.0.0.0:9229 --env-file=.env index.js --file=test_jobs/screenshot1.json
```

To start an app with a test job without using the cloud (to save files locally)
```shell
node --env-file=.env index.js --local=true --file=test_jobs/screenshot1.json
```

### Screenshot worker identity

Chromium and WebKit include `DiffyBot/1.0 (+https://docs.diffy.website/features/diffy-bot)`
in the User-Agent on every screenshot request. A custom `User-Agent` in `args.headers`
changes the browser string and keeps this suffix. The worker uses its default browser
string when it recognizes another bot's identity, including the old Googlebot setting.

To exclude screenshot visits from analytics, skip tracking when
`navigator.userAgent.includes('DiffyBot/1.0')` is true. See
[Diffy bot](https://docs.diffy.website/features/diffy-bot) for the full default header
and the IP addresses used by projects with the single IP option enabled.

### Screenshot worker hostname

Use **Download console log** on either side of a Diffy comparison. The first entry
shows `[Diffy] Worker hostname` and includes the server name in `workerHostname`.
Chromium and WebKit captures include this entry, even when the page logs nothing.
During a gradual rollout, only captures from updated workers have this field.

### Form login and protected screenshots

The worker checks whether the submit button is clickable before submitting. A slow
navigation after a click never triggers a second click. If an overlay blocks a native
button, the worker uses Enter. Custom controls retain the DOM click fallback.

For background logins the worker watches main-frame fetch and XMLHttpRequest
POST, PUT and PATCH requests from submission through their redirects. It waits
for 400 ms without another matching request, with a 15-second limit after the
submit action. A normal page navigation skips the quiet period. The worker
then checks the destination even if background activity continued past the limit.

For jobs using a login form, the worker checks the destination after navigation
and again immediately before capture. It recognizes a visible WordPress login form
even at a custom URL. For other forms, the worker looks for both the password and
submit controls after a redirect back to the configured login URL or the URL where
the form appeared. This covers Drupal redirecting `/user` to `/user/login`.
The check compares origins and paths, ignoring query strings and trailing slashes.

If the login form returns, the worker retries once in a fresh browser context.
An explicit WordPress rejection ends the job immediately. A persistent login
screen produces an authentication error and skips further queue retries.
HTTP Basic, cookie-only and public jobs skip these form checks.

Run `node --test test/form-auth.integration.js` with Chromium installed to check
these flows against a local HTTP server with test credentials.

### Chromium font diagnostics

In Diffy, use **Download console log** for each side of a comparison and search for
`[Diffy] Font diagnostics`. Local captures use the same JSON array in the `jsConsole` file.
Each Chromium screenshot includes an info entry with a `fontDiagnostics` object.

- Compare `samples` by element tag and page coordinates (CSS pixels). Each sample contains
  the computed `css` and the `fonts` Chromium used for its direct text. Check `postScriptName`,
  `familyName`, `isCustomFont` and `glyphCount` for each font. A single element can use more
  than one font. The log also records the Chromium version and worker platform and architecture.
- Check `failedRequests` for font requests that received HTTP errors or failed at the network
  level from navigation through capture, including requests from frames. The worker keeps
  up to 50 failures. `failuresTruncated` indicates more. Diagnostic URLs omit credentials,
  query strings, fragments and inline data.
- Check `failedFaces` for font loading or decoding errors, including invalid files that
  returned HTTP 200. `fontSetStatus` records whether the document was still loading fonts.

Immediately after capture, the worker checks up to 2,000 text nodes and samples up to 32
representative elements in the main document. It excludes iframe and shadow DOM text.
The samples describe the page before any screenshot file cropping. `truncated` flags a
sampling or font face limit and `skipped` counts elements Chromium could no longer inspect.
If inspection fails or exceeds one second, `error` records `unavailable` or `timeout`.
The screenshot and recorded request failures are still saved.

Run `node --test test/font-diagnostics.integration.js` to verify rendering and failure
reporting with Chromium and a local HTTP server.

### Embedded iframes (forms, widgets)

Before the final page height is measured the worker waits for web fonts inside every child
iframe and dispatches a `resize` event there, so embeds that size themselves from inside an
iframe (JotForm widgets, iframe-resizer, HubSpot forms) re-measure with their final fonts instead
of keeping a height computed while the font was still loading. Every wait is capped, so the step
adds about one second per screenshot and cannot stall a job.

See `test_jobs/iframe-embed-settle.json` for a page that needs it.

### Job queue

Workers poll the SQS queue named in `JOB_QUEUE_NAME`:

```dotenv
JOB_QUEUE_NAME=ScreenshotJobsChrome158
```

### Release container to docker hub
```shell
cd docker
make VERSION=<release_version> push
```

If you get an error 
```shell
ERROR: Multi-platform build is not supported for the docker driver.
Switch to a different driver, or turn on the containerd image store, and try again.
```

Run 
```shell
docker buildx create --use --platform=linux/arm64,linux/amd64 --name multi-platform-builder
```

If you see when creating buildx image
```shell
ERROR: existing instance for "multi-platform-builder" but no append mode, specify the node name to make changes for existing instances
```

you can remove it
```shell
docker buildx ls
docker buildx rm multi-platform-builder
```

### Chrome

Production workers and the Docker image run Chrome for Testing 158.0.8127.36 at
`/usr/bin/chromium-browser`, driven by Playwright 1.65.0 (bundled Chromium 158).
Downloads: https://googlechromelabs.github.io/chrome-for-testing/

When upgrading Chrome, change these together:
- the Chrome for Testing build on the servers and `CHROME_VERSION` in `docker/Dockerfile`
- `playwright` / `playwright-core` in `package.json` (pin the release whose bundled Chromium
  has the same major; check `browsers.json` in the package) and `playwright@` in the Dockerfile
- the `Chrome/<major>.0.0.0` default user agent in `lib/request-headers.js` and its expected
  value in `test/user-agent.test.js`

After upgrading Chrome or Playwright, run `node --test test/chromium-user-agent.integration.js`.
It checks headless window dimensions after resizing and the User-Agent on service worker
registration and updates. The test uses a local HTTP server and either
`/usr/bin/chromium-browser` or the Chrome for Testing build installed by Playwright.
Recheck `restoreHeadlessDefaults` in `lib/chromiumBrowser.js` on Playwright upgrades because
it relies on Playwright's internal browser settings.

Create a job in SQS. Once created edit it and clear "Access policy" section. 

Additionally installed fonts on production workers:
```shell
apt-get update && apt-get install -y fontconfig fonts-ipafont-gothic fonts-wqy-zenhei fonts-thai-tlwg fonts-kacst      --no-install-recommends
apt-get install ttf-mscorefonts-installer
apt-get install fonts-ubuntu  fonts-noto-color-emoji  fonts-noto-cjk fonts-ipafont-gothic  fonts-wqy-zenhei fonts-kacst fonts-freefont-ttf fonts-liberation fonts-thai-tlwg fonts-indic
apt-get install fonts-lato fonts-open-sans fonts-roboto
apt install fonts-dejavu-core

fc-cache -f -v
```

To check fonts
```shell
fc-match system-ui
```

### Make changes to the container

Once you have done your changes you can publish newer version of container to Docker Hub https://ddev.readthedocs.io/en/stable/developers/release-management/#pushing-docker-images-manually

```shell
cd docker
docker buildx use ddev-builder-multi
# Adjust the tag
make VERSION=0.0.1 push
```

### Chrome version validation

To validate Chrome run screenshot on https://vrt-test.diffy.website

Project's settings:
```YAML
basic:
    name: 'Chrome validation 1'
    environments:
        production: 'https://vrt-test.diffy.website'
        staging: ''
        development: ''
    breakpoints:
        - 1200
    pages:
        - /
    monitoring:
        days: {  }
        type: ''
        schedule_time: '12:30 AM'
        schedule_time_zone: Europe/London
        compare_with: last
advanced:
    mask: ''
    remove: '#mask'
    isolate: '#remove'
    delay: 10
    scroll: true
    headers:
        - { value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.11; rv:46.0) Gecko/20100101 Firefox/46.0', header: User-Agent }
    cookies: CUSTOM=cookie;
    custom_js: "var div = document.getElementById('custom-javascript');\ndiv.innerHTML += ' Extra content added!';"
    custom_css: "#custom-css {\n  background-color: red;\n}"
    mock_content:
        - { type: title, selector: '#timestamp' }
    login:
        type: ''
        click_element: false
        click_element_selector: ''
        login_url: ''
        username: ''
        password: ''
        username_selector: ''
        password_selector: ''
        submit_selector: ''
        after_login_selector: ''
    performance:
        workers_production: 30
        workers_nonproduction: 10
        workers_production_delay: 0
        workers_nonproduction_delay: 0
    stabilize: true
</code>
```

