import path from "path";
import fs from "fs";

export const sleepTimeout = (waitTimeInMs: number) => new Promise(resolve => setTimeout(resolve, waitTimeInMs));

export const saveToEnvFile = (key: string, value: string) => {
    const envPath = path.resolve(process.cwd(), '.env');
    const content: string = fs.readFileSync(envPath, {encoding: 'utf8'});
    let mapEnv = {};
    content.split('\n').filter(line => !!line).forEach((line) => {
        const parts = line.trim().split(/=/);
        mapEnv[parts[0]] = parts[1];
    });
    mapEnv[key] = value;
    fs.writeFileSync(envPath, Object.keys(mapEnv).map(k => `${k}=${mapEnv[k]}`).join('\n'), 'utf8');
};

export const generateMac = (newMac: string) => {
    let mac = process.env.MAC;
    if (!mac) {
        process.env.MAC = newMac;
        mac = process.env.MAC;
        saveToEnvFile("MAC", mac);
        return mac;
    } else {
        if (mac === newMac) {
            return mac;
        } else {
            throw Error(`MAC exists`);
        }
    }
}

export async function waitUntil(predicate: any, timeout: number = 10000) {
    return await new Promise(resolve => {
        const interval = setInterval(() => {
            if (predicate()) {
                resolve('foo');
                clearInterval(interval);
            }
        }, timeout);
    });
}

