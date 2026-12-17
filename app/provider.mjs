import { createChatGPT } from '../vendor/siwc/index.js';
import catalog from './capabilities.json' with { type: 'json' };
import { effort, effortList } from './reasoning.mjs';

// `override` is a per-model user setting of a configured provider (app/providers/settings.mjs); it wins over the catalog.
// Exact entry first; else the longest catalog key that ends in `*` and is a prefix of the model id.
function entryFor(models, key) {
  if (!models) return undefined;
  if (Object.hasOwn(models, key)) return models[key];
  let best = '';
  for (const name of Object.keys(models)) if (name.endsWith('*') && key.startsWith(name.slice(0, -1)) && name.length > best.length) best = name;
  return best ? models[best] : undefined;
}
export function describe(model, config = catalog['chatgpt-plan'], override = {}) {
  const {slug:id, displayName:label, modalities, context} = model;
  const key = id.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  const caps = {...config.fallback, ...entryFor(config.models, key), ...override};
  if (Array.isArray(modalities)) caps.images = modalities.includes('image');
  // Thinking levels: the listing first, then the catalog entry, else null (Auto: nothing is sent and the picker is hidden).
  const listed = effortList(model.supportedReasoningLevels), from = listed.length ? {levels:listed,default:model.defaultReasoningLevel} : caps.reasoning;
  const levels = effortList(from?.levels), reasoning = levels.length ? {levels,default:levels.includes(effort(from.default)) ? from.default : null} : null;
  const result = {id,label,webSearchPotential:caps.webSearchPotential === true,context:Number.isSafeInteger(context) && context >= 4096 ? context : caps.context,reasoning};
  for (const [flag,enabled] of Object.entries(config.route)) result[flag] = Boolean(enabled && caps[flag]);
  return result;
}

export function createProvider({storageDir, safeStorage, shell, trace, chatgpt = createChatGPT}) {
  function available() { return process.platform === 'win32' && safeStorage.isEncryptionAvailable(); }
  function check() { if (!available()) throw Error('Windows credential encryption is unavailable.'); }
  const client = chatgpt({
    appName:'Glidebridge', appId:'glidebridge', redirectPort:0, sendHostId:true, storageDir,
    credentialEncryption:{
      id:'glidebridge-dpapi-v1',isAvailable:available,
      encrypt(value) { check(); return safeStorage.encryptString(value); },
      decrypt(value) { check(); return safeStorage.decryptString(Buffer.from(value)); }
    },
    async openBrowser(url) {
      const parsed = new URL(url);
      if (parsed.origin !== 'https://auth.openai.com' || parsed.username || parsed.password)
        throw Error('Invalid authorization URL.');
      await shell.openExternal(parsed.href);
    }
  });
  let warmedAt=-Infinity;
  return {
    async signIn() {
      check();
      const current = await client.getSession();
      return client.signIn({reconsent:current.status === 'connected' && !current.sharing});
    },
    cancelSignIn:()=>client.cancelSignIn(),
    disconnect:()=>client.disconnect(),
    session:()=>client.getSession(),
    async models(){return (await client.listModels()).map(m=>({...describe(m),provider:'chatgpt',route:'siwc-http-v1'}));},
    // Warms the connection only (token refresh, DNS, TLS): at most one model listing per 60 s, errors ignored, no tokens.
    async warm(now=Date.now()){if(now-warmedAt<60000)return false;warmedAt=now;try{await client.listModels();return true;}catch{return false;}},
    run: options => client.streamResponse({...options, onTraceRequest: payload => trace?.begin(payload,{sessionId:options.traceSessionId, requestKind:options.requestKind,route:'siwc-http-v1'})})
  };
}
