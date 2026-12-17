// #18 incremental reader for the argument JSON of one `desktop_batch` call.
// Text arrives in small pieces. It reports each top-level field and each complete object of the "steps" array as soon as its closing
// brace arrives. It never reports half of a step. After the first problem it reports one error and nothing more.
//
//   const stream=new StepStream();
//   for(const event of stream.push(delta))…   // more pieces, in order
//   for(const event of stream.end())…         // the call is over: an early end is an error
//
// Events:
//   {type:'field',key,value,beforeSteps}  a top-level field other than "steps" (frame is a field)
//   {type:'steps-start'}                  the "steps" array opened; fields seen before it were already reported
//   {type:'step',index,value}             one complete element of "steps" (any JSON value: the checker judges it)
//   {type:'steps-end',count}              the "steps" array closed
//   {type:'done'}                         the top-level object closed
//   {type:'error',message}                invalid JSON or an unusable shape; nothing follows
export class StepStream {
  #mode='start';     // start | key | colon | value | array | afterValue | done | failed
  #key=null;         // the key whose value is being read
  #collect=null;     // text of the value being read: {text, depth, inString, escape, kind}
  #into=null;        // 'field' | 'step'
  #keyText='';
  #keyEscape=false;
  #seen=new Set();
  #stepsOpen=false;
  #stepsClosed=false;
  #count=0;
  #size=0;
  #events=[];
  constructor({maxChars=400000}={}){this.maxChars=maxChars;}
  get failed(){return this.#mode==='failed';}
  get complete(){return this.#mode==='done';}
  get stepsClosed(){return this.#stepsClosed;}

  push(text){
    this.#events=[];
    if(this.#mode==='failed')return [];
    for(const ch of String(text)){
      if(++this.#size>this.maxChars){this.#fail('The tool call is too long.');break;}
      this.#char(ch);
      if(this.#mode==='failed')break;
    }
    return this.#events;
  }
  end(){
    this.#events=[];
    if(this.#mode==='failed')return [];
    if(this.#mode!=='done')this.#fail('The tool call ended before the batch was complete.');
    return this.#events;
  }

  #fail(message){this.#mode='failed';this.#collect=null;this.#events.push({type:'error',message});}
  #emit(event){this.#events.push(event);}
  #char(ch){
    const mode=this.#mode;
    const space=ch===' '||ch==='\n'||ch==='\r'||ch==='\t';
    if(mode==='value'||(mode==='array'&&this.#collect)){this.#value(ch,space);return;}
    if(mode==='key'&&this.#collect===null&&this.#keyText!==''){this.#keyChar(ch);return;}
    if(space)return;
    switch(mode){
      case 'start':
        if(ch==='{')this.#mode='key';else this.#fail('The tool call is not a JSON object.');
        return;
      case 'key':
        if(ch==='"'){this.#keyText='"';this.#keyEscape=false;}
        else if(ch==='}'&&this.#seen.size===0)this.#close();
        else this.#fail('The tool call is not valid JSON.');
        return;
      case 'colon':
        if(ch===':'){this.#mode='value';this.#collect=null;}else this.#fail('The tool call is not valid JSON.');
        return;
      case 'array':
        if(ch===']'&&this.#count>=0&&this.#canClose){this.#closeSteps();return;}
        if(ch===','&&this.#afterElement){this.#afterElement=false;this.#canClose=false;return;}
        if(this.#afterElement){this.#fail('The tool call is not valid JSON.');return;}
        this.#begin(ch,'step');
        return;
      case 'afterValue':
        if(ch===','){this.#mode='key';this.#keyText='';}
        else if(ch==='}')this.#close();
        else this.#fail('The tool call is not valid JSON.');
        return;
      case 'done':
        this.#fail('Unexpected text after the end of the tool call.');
        return;
    }
  }
  #afterElement=false;
  #canClose=true;
  #keyChar(ch){
    this.#keyText+=ch;
    if(this.#keyEscape){this.#keyEscape=false;return;}
    if(ch==='\\'){this.#keyEscape=true;return;}
    if(ch!=='"')return;
    let key;
    try{key=JSON.parse(this.#keyText);}catch{this.#fail('The tool call is not valid JSON.');return;}
    if(this.#seen.has(key)){this.#fail('The tool call repeats the field "'+key.slice(0,30)+'".');return;}
    this.#seen.add(key);this.#key=key;this.#keyText='';this.#mode='colon';
  }
  // The first character of a value. Its type decides how far it reaches.
  #begin(ch,into){
    this.#into=into;
    const kind=ch==='{'||ch==='['?'nested':ch==='"'?'string':'scalar';
    if(kind==='scalar'&&!/[-0-9a-z]/i.test(ch)){this.#fail('The tool call is not valid JSON.');return;}
    this.#collect={text:ch,depth:kind==='nested'?1:0,inString:kind==='string',escape:false,kind};
    if(into==='field'&&this.#key==='steps'&&ch==='['){
      // The steps array is read element by element instead of as one value.
      this.#collect=null;this.#mode='array';this.#stepsOpen=true;this.#count=0;this.#afterElement=false;this.#canClose=true;
      this.#emit({type:'steps-start'});
    }else if(into==='field')this.#mode='value';
    else this.#mode='array';
  }
  #value(ch,space){
    if(this.#collect===null){
      if(space)return;
      if(this.#mode==='value'&&this.#key==='steps'&&ch!=='['){this.#fail('"steps" must be an array.');return;}
      this.#begin(ch,this.#mode==='value'?'field':'step');
      return;
    }
    const c=this.#collect;
    if(c.kind==='scalar'){
      if(/[-+.0-9a-z]/i.test(ch)){c.text+=ch;return;}
      this.#finish();
      if(this.#mode!=='failed')this.#char(ch);
      return;
    }
    c.text+=ch;
    if(c.inString){
      if(c.escape)c.escape=false;
      else if(ch==='\\')c.escape=true;
      else if(ch==='"'){c.inString=false;if(c.depth===0)this.#finish();}
      return;
    }
    if(ch==='"')c.inString=true;
    else if(ch==='{'||ch==='[')c.depth++;
    else if(ch==='}'||ch===']'){if(--c.depth===0)this.#finish();}
  }
  // A whole value was read: parse exactly that slice.
  #finish(){
    const {text}=this.#collect;this.#collect=null;
    let value;
    try{value=JSON.parse(text);}catch{this.#fail('The tool call is not valid JSON.');return;}
    if(this.#into==='step'){
      this.#emit({type:'step',index:this.#count++,value});
      this.#afterElement=true;this.#canClose=true;this.#mode='array';
    }else{
      this.#emit({type:'field',key:this.#key,value,beforeSteps:!this.#stepsOpen});
      this.#mode='afterValue';
    }
  }
  #closeSteps(){
    this.#stepsClosed=true;this.#mode='afterValue';
    this.#emit({type:'steps-end',count:this.#count});
  }
  #close(){this.#mode='done';this.#emit({type:'done'});}
}
