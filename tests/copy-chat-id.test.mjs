import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

// "Copy chat ID" (Chats → Current chat): main copies the ID of the open chat only, so the user can share it when debugging.
const read=path=>readFileSync(new URL(path,import.meta.url),'utf8').replace(/\r\n/g,'\n');

test('main copies only the open chat ID with the Electron clipboard; the widget and the device check cannot call it',()=>{
  const main=read('../app/main.mjs');
  assert.match(main,/^import \{[^}]*\bclipboard\b[^}]*\} from 'electron';/m);
  const start=main.indexOf("case 'copyChatId':{");
  assert.ok(start>0);
  const body=main.slice(start,main.indexOf("case 'setStopHotkey'",start));
  assert.match(body,/const id=store\.activeId;/);
  assert.match(body,/if\(p\.id!==undefined&&p\.id!==id\)throw Error\('Open the chat first, then copy its ID\.'\);/);
  assert.match(body,/clipboard\.writeText\(id\);return \{copied:true\};/);
  // The second place is copyMcp (the MCP key or a client config; owner decision): the key never goes to the renderer.
  assert.equal(main.match(/\bclipboard\./g).length,2,'main writes the clipboard in copyChatId and copyMcp only');
  const mcp=main.slice(main.indexOf("case 'copyMcp':{"),main.indexOf('default:throw',main.indexOf("case 'copyMcp':{")));
  assert.match(mcp,/clipboard\.writeText\(p\.what==='key'\?key:mcpConfig\(key,p\.client\)\);\s*return \{copied:true\};/);
  const widget=main.slice(main.indexOf('if(fromWidget){'),main.indexOf('if(ev.sender!==w.webContents'));
  assert.doesNotMatch(widget,/copyChatId|copyMcp/);
  assert.doesNotMatch(main.match(/const deviceAllowedWhileChecking=[^\n]*/)[0],/copyChatId|copyMcp/);
});

test('the Chats panel shows the button next to Rename; the renderer sends the open chat ID and shows "Chat ID copied"',()=>{
  const html=read('../ui/index.html'),ui=read('../ui/ui.js');
  assert.match(html,/<h3>Current chat<\/h3><div class="buttonGroup"><button id="copySessionId" type="button">Copy chat ID<\/button><button id="renameSession">Rename<\/button><\/div>/);
  assert.match(ui,/\$\('copySessionId'\)\.disabled = Boolean\(lock\);/);
  const handler=ui.slice(ui.indexOf("$('copySessionId').onclick"),ui.indexOf("$('renameForm').onsubmit"));
  assert.match(handler,/if \(sessionLock\(\)\) return;/);
  assert.match(handler,/await call\('copyChatId',\{id:state\.sessionId\}\)/);
  assert.match(handler,/textContent = 'Chat ID copied';/);
  assert.doesNotMatch(ui,/navigator\.clipboard\.writeText\(state\.sessionId/);
});
