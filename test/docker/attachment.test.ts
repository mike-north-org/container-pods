/**
 * Feed the isolated helper split records without any runtime or host authority.
 * @see https://github.com/moby/moby/blob/docker-v29.10.1/daemon/server/router/container/exec.go
 * @see https://github.com/moby/moby/blob/docker-v29.10.1/daemon/monitor.go
 */
import { it, expect } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import { attachmentSource } from '../../src/docker/attachment-source.js';

it('accepts only intact, attributable streams and agreeing event evidence', async () => {
  const python = process.env.DOCKER_TEST_PYTHON;
  if (!python) throw Error('Hosted interpreter required');
  const result = await createLocalExec()({
    command: python,
    args: [
      '-I',
      '-S',
      '-B',
      '-c',
      String.raw`
import io, re, json, struct, hashlib
LIMIT=4194304
def require(value):
    if not value: raise ValueError()
def decode(data): return json.loads(data)
` +
        attachmentSource +
        String.raw`
def reject(fn,*args):
    try: fn(*args)
    except ValueError: return
    raise AssertionError()
def frame(channel,data):
    return struct.pack('>B3xI',channel,len(data))+data
def observe(data,tty=False):
    outputs=[bytearray(),bytearray()]
    drain(io.BufferedReader(io.BytesIO(data),buffer_size=2),tty,outputs)
    return outputs
assert observe(frame(1,b'\xff')+frame(2,b'\0'))==[b'\xff',b'\0']
assert observe(b'\xff\0',True)==[b'\xff\0',b'']
for data in (frame(0,b''),frame(3,b'err'),frame(1,b'a')[:-1],b'\1',b'\1\1'+bytes(6)):
    reject(observe,data)
for ch in (1,2):
    reject(observe,frame(ch,b'exec att')+frame(ch,b'ach failed'))
    reject(observe,frame(ch,b'exec atta'))
reject(observe,b'exec attach failed: broken',True)
reject(observe,b'exec atta',True)
def unpack(data):
    result=[bytearray(),bytearray()]
    code=decode_guest(data,result,False)
    return result,code
record=struct.pack('>BI',1,2)+b'ok'
end=struct.pack('>BIII',0,126,2,0)+hashlib.sha256(record).digest()
assert unpack(record+end)==([b'ok',b''],126)
for data in (record,end,record+end[:-1],record+end+b'x',record[:-1]+b'x'+end):
    reject(unpack,data)
def chunk(data):
    return b'%x\r\n'%len(data)+data+b'\r\n'
def event(code,action='exec_die',ident='container',key='exec'):
    record=json.dumps(dict(Type='container',Action=action,Actor=dict(ID=ident,Attributes=dict(execID=key,exitCode=code)))).encode()+b'\n'
    return chunk(record[:3])+chunk(record[3:])
def verify(data):
    require(witness(io.BufferedReader(io.BytesIO(data)),'container','exec')==126)
verify(event('126'))
# A matching line and a conflicting prefix share the last available chunk.
line=json.dumps(dict(Type='container',Action='exec_die',Actor=dict(ID='container',Attributes=dict(execID='exec',exitCode='126')))).encode()
reject(verify,chunk(line+b'\n'+line[:-5]))
for data in (event('127'),event('126','exec_detach'),event('126',ident='other'),event('126',key='other'),event('0126'),event('256'),event('126')+event('127'),event('126')[:-3],b'0\r\n\r\n'):
    reject(verify,data)
`,
    ],
  });
  expect(result).toMatchObject({ exitCode: 0, stderr: '' });
});
