import {ChildProcess, exec, execSync} from "child_process";
import axios from "axios";
import {sleepTimeout} from "../shared/utils";


export class ChromeProcessor {

    static async checkChromeDebug(port: number): Promise<boolean> {
        try {
            const response = await axios.get(`http://127.0.0.1:${port}/json/version`);
            return response.status === 200;
        } catch (error) {
            console.error('Error fetching data:', error.message);
            return false;
        }

    }

    static runChromeByCommand(profileDir: string, port: number, proxyServer: string): ChildProcess {
        const chromePath = execSync(
            'reg query "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe" /ve',
            {encoding: 'utf8'}
        ).match(/REG_SZ\s+(.+)/)[1];

        // Dùng Chrome User Data thật (có cookie FB đã login)
        // Mặc định: %LOCALAPPDATA%\Google\Chrome\User Data
        const userDataDir = process.env.CHROME_USER_DATA_DIR
            || process.env.LOCALAPPDATA + '\\Google\\Chrome\\User Data';

        const proxyArg = proxyServer ? `--proxy-server=${proxyServer}` : '';
        const cmd = `"${chromePath}" --remote-debugging-port=${port} ${proxyArg} --user-data-dir="${userDataDir}" --profile-directory="${profileDir}" --no-default-browser-check --no-first-run --disable-infobars --origin-trial-disabled-features="CanvasTextNg|WebAssemblyCustomDescriptors" --flag-switches-begin --flag-switches-end`;
        console.log(`[Chrome] Launching: profile=${profileDir}, port=${port}, userDataDir=${userDataDir}`);
        return exec(cmd);
    }

    static async run(profileDir: string, port: number, proxyServer: string): Promise<ChildProcess> {
        let process: ChildProcess = null;
        let count = 0;
        while (count < 3) {
            const chromePortStatus = await this.checkChromeDebug(port)
            console.log(`chromePortStatus ${chromePortStatus}`);
            if (!chromePortStatus) {
                this.killProcess(process);
                process = this.runChromeByCommand(profileDir, port, proxyServer);
            } else {
                return process;
            }
            count += 1;
            await sleepTimeout(5000);
        }
        return null;
    }

    static killProcess(process: ChildProcess) {
        if (!process) {
            return;
        }
        process.kill('SIGKILL');
    }
}



