import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './files.js';
import { getIndexDir } from './paths.js';
const fileOfIt = () => path.join(getIndexDir(), 'originals.json');
/** Whether it is to be asked before the index here is. */
export const isSearchedElsewhere = () => readJson(fileOfIt())?.search === true;
/** Without a certificate the token and the conversation can be read on the way, so that has to be asked for: `allowHttp`, for a way that is encrypted by itself (a VPN). */
export function otherComputer() {
    const file = fileOfIt();
    const { url, tokenFile, allowHttp } = readJson(file) ?? {};
    const parsed = typeof url === 'string' && URL.canParse(url) ? new URL(url) : undefined;
    if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || typeof tokenFile !== 'string') {
        throw new Error(`${file} should say {"url": "https…", "tokenFile": "a file with the token"}`);
    }
    const isHere = /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(parsed.hostname);
    if (parsed.protocol === 'http:' && !isHere && allowHttp !== true) {
        throw new Error(`${file} names an http address, where the token can be read on the way: take https, or say "allowHttp": true if the way is encrypted by itself`);
    }
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    // What fetch says of a header it does not take has the header in it.
    if (!/^[\x21-\x7e]+$/.test(token))
        throw new Error(`${tokenFile} should hold the token and nothing else`);
    return { url: parsed.href.replace(/\/+$/, ''), token };
}
