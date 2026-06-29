import {Browser, Page} from "puppeteer-core";

export interface ProfileDescriptor {
    id: string;
    platform: string;
    port: number;
    profileDir: string;
    proxy?: any;
}

export interface ActiveProfile extends ProfileDescriptor {
    browser: Browser;
    page: Page;
}

export function normalizeProfileDir(profileId: string, requested?: string): string {
    const fallback = `Profile_${profileId}`;
    const value = requested || fallback;
    return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}

export class ProfileRegistry {
    private readonly profiles = new Map<string, ActiveProfile>();
    private readonly locks = new Set<string>();

    find(profileId: string): ActiveProfile | null {
        const active = this.profiles.get(profileId);
        if (!active || active.page.isClosed()) {
            this.profiles.delete(profileId);
            return null;
        }
        return active;
    }

    findByPort(port: number): ActiveProfile | null {
        for (const active of this.profiles.values()) {
            if (active.port === port && !active.page.isClosed()) return active;
        }
        return null;
    }

    get(descriptor: ProfileDescriptor): ActiveProfile | null {
        const active = this.profiles.get(descriptor.id);
        if (!active || active.page.isClosed()) {
            this.profiles.delete(descriptor.id);
            return null;
        }
        if (active.port !== descriptor.port || active.platform !== descriptor.platform) {
            throw new Error("PROFILE_SESSION_MISMATCH");
        }
        return active;
    }

    register(descriptor: ProfileDescriptor, browser: Browser, page: Page): ActiveProfile {
        const active: ActiveProfile = {...descriptor, browser, page};
        this.profiles.set(descriptor.id, active);
        page.once("close", () => this.profiles.delete(descriptor.id));
        return active;
    }

    acquire(profileId: string): boolean {
        if (this.locks.has(profileId)) return false;
        this.locks.add(profileId);
        return true;
    }

    release(profileId: string): void {
        this.locks.delete(profileId);
    }

    async stop(profileId: string): Promise<void> {
        const active = this.profiles.get(profileId);
        if (active) {
            try {
                await active.browser.close();
            } catch (_) {
                try {
                    active.browser.disconnect();
                } catch (_) {
                    // Browser may already be closed or disconnected.
                }
            }
        }
        this.profiles.delete(profileId);
        this.locks.delete(profileId);
    }

    async stopAll(): Promise<void> {
        await Promise.all([...this.profiles.keys()].map(profileId => this.stop(profileId)));
    }
}
