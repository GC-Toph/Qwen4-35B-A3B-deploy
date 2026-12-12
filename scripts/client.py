#!/usr/bin/env python3
import argparse
import json
import os
import urllib.request

p = argparse.ArgumentParser(description='Qwen4 local OpenAI-compatible chat test')
p.add_argument('prompt')
p.add_argument('--port', type=int, default=18080)
p.add_argument('--max-tokens', type=int, default=1024)
a = p.parse_args()
key = os.environ.get('QWEN_API_KEY')
if not key:
    p.error('Set QWEN_API_KEY first')
body = {'model': 'qwen4-35b-a3b', 'messages': [{'role': 'user', 'content': a.prompt}], 'max_tokens': a.max_tokens, 'stream': False}
req = urllib.request.Request(f'http://127.0.0.1:{a.port}/v1/chat/completions', data=json.dumps(body).encode(), headers={'Authorization': 'Bearer '+key, 'Content-Type': 'application/json'})
client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
with client.open(req, timeout=300) as response:
    result = json.load(response)
message = result['choices'][0]['message']
print(message.get('content') or json.dumps(message, ensure_ascii=False, indent=2))
