import test from 'node:test';
import assert from 'node:assert/strict';
import {instructions} from '../app/tools.mjs';

// The Output rules must name only formats that ui/ui.js (formatReply) renders.
test('output rules teach the rendered Markdown subset and its limits',()=>{
  const main=instructions(false);
  const output=main.slice(main.indexOf('## Output'));
  assert.match(output,/\| File \| Size \|[\s\S]*\|---\|--:\|/,'table example with separator row');
  assert.match(output,/```powershell/,'fenced code with a language tag');
  assert.match(output,/\[label\]\(https:\/\/example\.com\/page\)/,'https link syntax');
  assert.match(output,/- \[ \][\s\S]*- \[x\]/,'checklists');
  assert.match(output,/hands-free mode, write plain sentences/i);
  assert.match(output,/Not supported: HTML, images, math and rendered diagrams/);
  assert.match(output,/fenced block labeled suggestion/);
});
