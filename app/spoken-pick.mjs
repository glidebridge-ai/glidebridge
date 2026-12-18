// Whole-phrase answer to an open hands-free question (app/engine.mjs onText): "2", "two", "option 3", "the second one",
// «۲», «دو», «دومی», «گزینه ۲», the exact text of an option, or for multi "one and three" / «یک و سه».
// Returns sorted unique option indexes, or null: then the words go to the model as before. English and Persian only.
// Sound-alike words ("to", "too", "for") and Persian «نه» (also "no") are never numbers.
const NUMBER_WORDS=new Map(Object.entries({
  one:1,first:1,'1st':1,two:2,second:2,'2nd':2,three:3,third:3,'3rd':3,
  four:4,fourth:4,'4th':4,five:5,fifth:5,'5th':5,six:6,sixth:6,'6th':6,
  'یک':1,'یکی':1,'یه':1,'اول':1,'اولی':1,'اولین':1,
  'دو':2,'دوم':2,'دومی':2,'دومین':2,
  'سه':3,'سوم':3,'سومی':3,'سومین':3,
  'چهار':4,'چهارم':4,'چهارمی':4,'چهارمین':4,
  'پنج':5,'پنجم':5,'پنجمی':5,'پنجمین':5,
  'شش':6,'شیش':6,'ششم':6,'ششمی':6,'ششمین':6
}));
const MAX_TEXT=80;

// Lower case, ASCII digits, Persian letters for Arabic ones, no ZWNJ, no outer punctuation or quotes.
function normal(value){
  return String(value).normalize('NFKC').toLowerCase()
    .replace(/[\u06F0-\u06F9]/g,d=>String(d.charCodeAt(0)-0x06F0)).replace(/[\u0660-\u0669]/g,d=>String(d.charCodeAt(0)-0x0660))
    .replace(/\u064A/g,'\u06CC').replace(/\u0643/g,'\u06A9').replace(/\u200C/g,' ')
    .replace(/^[\s"'“”«»(]+|[\s"'“”«»).!?؟،,;:]+$/gu,'').replace(/\s+/g,' ');
}
// One spoken token: an option text first, then a number ("option", "number", "the … one" and «گزینه»/«شماره» are allowed around it).
function tokenIndex(token,options){
  const byText=options.findIndex(o=>o===token);
  if(byText>=0)return byText;
  if(token==='the one')return -1; // "The one" points at nothing.
  const bare=token.replace(/^(?:the )?(?:option |number |choice |no\.? ?|گزینه(?: ?ی)? ?|شماره(?: ?ی)? ?)?/u,'').replace(/(\S) one$/u,'$1');
  const n=/^[1-9]$/.test(bare)?Number(bare):NUMBER_WORDS.get(bare);
  return n?n-1:-1;
}
export function spokenPick(text,options,multi=false){
  if(typeof text!=='string'||!text.trim()||text.length>MAX_TEXT||!Array.isArray(options)||!options.length)return null;
  const said=normal(text).replace(/^(?:hey )?glide(?:bridge)?[\s,،:!.]*/u,'').replace(/^گلاید[\s,،:!.]*/u,'');
  if(!said)return null;
  const names=options.map(normal);
  const whole=names.indexOf(said); // An option may contain "and" or a comma: the whole phrase wins.
  if(whole>=0)return [whole];
  const tokens=said.replace(/\s*[,،&]\s*/g,'|').replace(/ (?:and|و) /g,'|').split('|').map(t=>t.trim());
  if(!multi&&tokens.length!==1)return null;
  const picks=tokens.map(t=>t?tokenIndex(t,names):-1);
  if(picks.some(i=>i<0||i>=options.length)||new Set(picks).size!==picks.length)return null;
  return picks.sort((a,b)=>a-b);
}
