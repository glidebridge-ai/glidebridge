import { createChatGPT } from '../vendor/siwc/index.js';
import catalog from './capabilities.json' with { type: 'json' };

export function describe(model, config = catalog['chatgpt-plan']) {
  const {slug:id, displayName:label, modalities, context} = model;
  const key = id.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  const caps = {...config.fallback, ...config.models[key]};
  if (Array.isArray(modalities)) caps.images = modalities.includes('image');
  const result = {id,label,webSearchPotential:caps.webSearchPotential === true,context:Number.isSafeInteger(context) && context >= 4096 ? context : caps.context};
  for (const [flag,enabled] of Object.entries(config.route)) result[flag] = Boolean(enabled && caps[flag]);
  return result;
}

export function createProvider({storageDir, safeStorage, shell, trace}) {
  function available() { return process.platform === 'win32' && safeStorage.isEncryptionAvailable(); }
  function check() { if (!available()) throw Error('Windows credential encryption is unavailable.'); }
  const client = createChatGPT({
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
  return {
    async signIn() {
      check();
      const current = await client.getSession();
      return client.signIn({reconsent:current.status === 'connected' && !current.sharing});
    },
    cancelSignIn:()=>client.cancelSignIn(),
    disconnect:()=>client.disconnect(),
    session:()=>client.getSession(),
    async models(){return (await client.listModels()).map(m=>describe(m));},
    run: options => client.streamResponse({...options, onTraceRequest: payload => trace?.begin(payload,{sessionId:options.traceSessionId, requestKind:options.requestKind,route:'siwc-http-v1'})})
  };
}
