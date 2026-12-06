/*
* Licensed to the Apache Software Foundation (ASF) under one
* or more contributor license agreements.  See the NOTICE file
* distributed with this work for additional information
* regarding copyright ownership.  The ASF licenses this file
* to you under the Apache License, Version 2.0 (the
* "License"); you may not use this file except in compliance
* with the License.  You may obtain a copy of the License at
*
*   http://www.apache.org/licenses/LICENSE-2.0
*
* Unless required by applicable law or agreed to in writing,
* software distributed under the License is distributed on an
* "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
* KIND, either express or implied.  See the License for the
* specific language governing permissions and limitations
* under the License.
*/

// Takes one full-page screenshot of each matching visual test case with the local build
// (dist/echarts.js), with the same runtime as `npm run test:visual` (seeded random numbers,
// a paused timeline, no CSS animations), and saves them to one folder for VisualCI.
// Recorded actions aren't replayed.
// usage: node test/runTest/visualci.js <out folder> <test name pattern>...
// e.g. node test/runTest/visualci.js visualci-out 'bar-*' 'axis-*'

const path = require('path');
const fs = require('fs');
const http = require('http');
const puppeteer = require('puppeteer');
const handler = require('serve-handler');
const glob = require('glob');
const {origin, port} = require('./config');
const {prepareEChartsLib, buildRuntimeCode, getVersionDir, getEChartsTestFileName} = require('./util');

const out = path.resolve(process.argv[2] || 'visualci-out');
const patterns = process.argv.slice(3);
const testDir = path.join(__dirname, '..');

const tests = [...new Set(patterns.flatMap(p => glob.sync(p + '.html', {cwd: testDir})))]
    .map(file => file.replace(/\.html$/, ''))
    .sort();
if (!tests.length) {
    throw new Error('No test cases match ' + patterns.join(' '));
}

async function screenshot(browser, runtimeCode, name) {
    const page = await browser.newPage();
    try {
        await screenshotPage(page, runtimeCode, name);
    }
    finally {
        await page.close().catch(() => {});
    }
}

async function screenshotPage(page, runtimeCode, name) {
    await page.setViewport({width: 800, height: 600});
    await page.setRequestInterception(true);
    page.on('request', request => request.continue(request.url().endsWith('dist/echarts.js')
        ? {url: `${origin}/test/runTest/${getVersionDir('', 'local')}/${getEChartsTestFileName()}`}
        : undefined
    ));
    page.on('dialog', dialog => dialog.dismiss());
    page.on('pageerror', err => console.error(`${name}: ${err}`));

    let started = false;
    await page.exposeFunction('__VRT_INIT__', () => {
        started = true;
    });
    // The runtime calls this once the charts have rendered and their animations ended.
    let onRendered;
    const rendered = new Promise(resolve => {
        onRendered = resolve;
    });
    await page.exposeFunction('__VRT_FULL_SCREENSHOT__', () => onRendered());
    for (const fn of ['__VRT_LOAD_ERROR__', '__VRT_LOG_ERRORS__', '__VRT_FINISH_ACTIONS__',
        '__VRT_ACTION_SCREENSHOT__', '__VRT_MOUSE_MOVE__', '__VRT_MOUSE_DOWN__', '__VRT_MOUSE_UP__']) {
        await page.exposeFunction(fn, () => {});
    }
    await page.evaluateOnNewDocument(runtimeCode);

    await page.goto(`${origin}/test/${name}.html?__RENDERER__=canvas&__COARSE__POINTER__=auto`, {
        waitUntil: 'networkidle2',
        timeout: 20000
    });
    if (!started) {
        await page.evaluate(() => __VRT_START__());
    }
    await Promise.race([
        rendered,
        new Promise((resolve, reject) => setTimeout(() => reject(new Error('not rendered in 30s')), 30000))
    ]);
    await page.mouse.move(0, 0);
    await page.screenshot({path: path.join(out, name + '.png'), fullPage: true, captureBeyondViewport: false});
}

async function main() {
    await prepareEChartsLib('', 'local');
    const server = http.createServer((request, response) => handler(request, response, {
        cleanUrls: false,
        public: path.join(__dirname, '../../')
    }));
    await new Promise(resolve => server.listen(port, resolve));

    fs.mkdirSync(out, {recursive: true});
    const runtimeCode = 'window.__VRT_PLAYBACK_SPEED__ = 1;\n' + await buildRuntimeCode();
    const launch = () => puppeteer.launch({
        args: [
            '--window-size=830,750',
            // Render the same pixels on every run
            '--force-color-profile=srgb',
            '--font-render-hinting=none',
            '--disable-lcd-text',
            '--disable-partial-raster',
            '--run-all-compositor-stages-before-draw'
        ]
    });
    let browser = await launch();
    const failed = [];
    for (const name of tests) {
        // A page that hangs can leave the browser stuck: start a new one and try once more.
        for (let attempt = 1; ; attempt++) {
            try {
                await screenshot(browser, runtimeCode, name);
                console.log(name);
                break;
            }
            catch (err) {
                console.error(`${name}: ${err.message}`);
                await browser.close().catch(() => {});
                browser = await launch();
                if (attempt === 2) {
                    failed.push(name);
                    break;
                }
            }
        }
    }
    await browser.close();
    server.close();
    console.log(`${tests.length - failed.length} screenshots in ${out}`);
    if (failed.length) {
        console.error(`Failed: ${failed.join(', ')}`);
        process.exitCode = 1;
    }
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
