// Structural check for the status picker, composer width and guild header fixes.
import fs from 'node:fs';
import { assert } from './lib.mjs';

const read = (p) => fs.readFileSync(new URL('../client/' + p, import.meta.url), 'utf8');
const app = read('app.js'); const css = read('style.css'); const dom = read('dom.js');
const rule = (sel) => (css.match(new RegExp('(^|\\n)' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}')) || [])[2] ?? null;

// status picker: no native <select>; a button that opens the app's own menu with status dots
assert.ok(!/h\(\s*['"]select['"][^)]*status/.test(app) && !/status-select/.test(app + css), 'status picker must not be a native <select>');
assert.match(app, /class:\s*'status-btn'/, 'status picker is a .status-btn button');
assert.match(app, /status-opt/, 'menu options carry status dots');
assert.ok(rule('.status-btn'), 'style.css styles .status-btn');

// composer spans the main column; the readable measure moves to the message text
const composer = rule('.composer');
assert.ok(composer && !/max-width/.test(composer), '.composer has no max-width cap');
assert.ok(!/\.messages > \* \{ max-width/.test(css), 'message rows are not capped at a fixed width');
assert.match(rule('.msg-text') || '', /max-width:\s*\d+ch/, 'message text keeps a readable measure in ch');

// guild header: a chevron shows the name opens a menu; invite has its own person-plus icon
assert.match(app, /guild-chev/, 'guild name carries a chevron');
assert.match(dom, /\binvite:\s*'/, 'dom.js defines an invite icon');
assert.match(app, /icon\('invite'\)/, 'the copy-invite button uses the invite icon');
console.log('ui polish checks passed');
