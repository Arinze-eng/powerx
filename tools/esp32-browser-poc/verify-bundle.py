#!/usr/bin/env python3
"""Check exact archive hash and every selected manifest file against tar members."""
import hashlib,json,sys,tarfile
from pathlib import Path
archive=Path(sys.argv[1] if len(sys.argv)>1 else '/tmp/powerx-wasm-assets/esp32wasm.tar')
root=Path(sys.argv[2] if len(sys.argv)>2 else '/tmp/powerx-wasm-assets/unpacked')
def digest(f):
 h=hashlib.sha256()
 while True:
  b=f.read(1024*1024)
  if not b: return h.hexdigest()
  h.update(b)
with archive.open('rb') as f: sha=digest(f)
assert sha=='ce2bdd62c0a0bde5876b941679ec6c626e0b54de28e1e7bdbeddc34220aad5e1',sha
m=json.loads((root/'manifest.json').read_text());b=m['boards']['esp32']
paths=set(['manifest.json',m['isystem'],*m['tools'],*b['templates'].values(),*b['headers'],*b['link']])
with tarfile.open(archive) as tar:
 for rel in sorted(paths):
  with tar.extractfile('./'+rel) as f: a=digest(f)
  with (root/rel).open('rb') as f: d=digest(f)
  assert a==d,rel
print('archive SHA-256:',sha)
print('manifest referenced files checked against tar:',len(paths))
print('chip/arch/board:',m['chip'],m['arch'],b['mcu'])
print('Arduino core 3.1.1:',sum('/esp32/3.1.1/' in p for p in b['headers']),'core/version headers')
print('PASS')
