import type {Express} from 'express';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';

/** Local, ephemeral HTTP only. No Telegram, AI, or sidecar requests. */
export async function serve(app: Express) {
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return {
        request: (path: string, init?: RequestInit) => fetch(base + path, {redirect: 'manual', ...init}),
        close: () => new Promise<void>((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
            server.closeAllConnections();
        }),
    };
}

export const jsonPost = (body: unknown): RequestInit => ({method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
export const cookieFrom = (response: Response) => response.headers.get('set-cookie')!.split(';')[0];
