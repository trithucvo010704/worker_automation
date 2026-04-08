import puppeteer from "puppeteer";
import {generateMac, sleepTimeout} from "../shared/utils.js";
import express from 'express';
import cors from 'cors';

import {ChromeProcessor} from "./chrome.js";
import {AgentWorker} from "./worker";

const app = express();
const port = 5000;
const corsOptions = {
    origin: '*', optionsSuccessStatus: 200 // Some legacy browsers (IE11, various SmartTVs) choke on 204
};

app.use(cors(corsOptions));
app.use(express.json());

app.get('/get_mac', (req, res) => {
    let mac = process.env.MAC;
    if (!mac) {
        res.status(400).json({
            message: 'MAC does not exist',
            status: 0,
        });
    } else {
        res.json({
            data: {
                value: mac
            },
            message: 'MAC exists',
            status: 1,
        });
    }
});

app.post('/set_mac', (req, res) => {
    try {
        let mac = generateMac(req.body.mac);
        AgentWorker.runInBackGround();
        res.json({
            data: {
                value: mac
            },
            message: 'MAC created',
            status: 1,
        });
    } catch (e) {
        res.status(400).json({
            message: e.message,
            status: 0,
        });
    }
});

app.post('/open_profile', async (req, res) => {
    const mac = process.env.MAC;
    const authMac = req.headers['x-machine-mac'];
    if (!authMac || authMac !== mac) {
        return res.status(401).send('Not authenticated');
    }
    const profile = req.body;
    const port = profile['port'];
    const proxy = profile['proxy'];
    try {
        await ChromeProcessor.run(`Profile_${profile['id']}`, port, proxy['url']);
        const browser = await puppeteer.connect({
            browserURL: `http://127.0.0.1:${port}`, defaultViewport: null
        });
        const page = await browser.newPage();
        await page.authenticate({
            username: proxy['user'], password: proxy['passwd']
        });
        await page.goto("https://www.browserscan.net/bot-detection", {
            waitUntil: "networkidle2"
        });
        res.json({
            status: 1,
            message: "Successfully"
        });
    } catch (err) {
        console.error(err);
        res.json({
            status: 0,
            message: "Failed"
        });
    }
});


export const runHttpServer = () => {
    app.listen(port, () => {
        console.log(`Machine app listening on port ${port}`);
    });
}

