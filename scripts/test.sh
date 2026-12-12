#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
need python3
python3 - "$PORT" "$KEY_FILE" <<'PY'
import json, pathlib, sys, urllib.request, urllib.error
base='http://127.0.0.1:'+sys.argv[1]
key=pathlib.Path(sys.argv[2]).read_text().strip()
# Ignore proxy environment for loopback requests.
client=urllib.request.build_opener(urllib.request.ProxyHandler({}))
def get(path, data=None, auth=True):
    headers={'Content-Type':'application/json'}
    if auth: headers['Authorization']='Bearer '+key
    req=urllib.request.Request(base+path, data=None if data is None else json.dumps(data).encode(), headers=headers)
    with client.open(req,timeout=180) as r: return json.load(r)
print('health:',get('/health',auth=False))
try:
    get('/v1/models',auth=False)
except urllib.error.HTTPError as e:
    if e.code not in (401,403): raise
    print('Unauthenticated request rejected:',e.code)
else:
    sys.exit('Unauthenticated /v1/models succeeded; verify server authentication before use.')
models=get('/v1/models'); print('models:',models)
ids=[m['id'] for m in models['data']]
assert 'qwen4-35b-a3b' in ids, ids
result=get('/v1/chat/completions',{'model':'qwen4-35b-a3b','messages':[{'role':'user','content':'请用一句话介绍你自己。'}],'max_tokens':512,'temperature':0.6,'stream':False})
print(json.dumps(result,ensure_ascii=False,indent=2))
assert result.get('choices'), 'No completion choices'
PY
