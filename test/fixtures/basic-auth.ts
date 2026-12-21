import cds from '@sap/cds';

/** A login of the image's basic auth. */
interface BasicUser { password: string; roles: string[] }

/** Boots the services with the image's transport auth and these logins. Call it before `cds.test()`. */
export function useBasicAuth(users: Record<string, BasicUser>, options: { realm?: string; basicThrottle?: { maxFailures: number } } = {}): void {
    // CAP types `users` as its mocked set, which names six fixed users and has no password.
    cds.env.requires.auth = { kind: 'basic', impl: '@odatano/cap-auth', ...options, users: users as unknown as typeof cds.env.requires.auth.users };
}

/** The Authorization header of a basic login. */
export const basicLogin = (user: string, password: string) => ({ authorization: 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64') });
