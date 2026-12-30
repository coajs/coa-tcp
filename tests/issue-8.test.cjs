const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const Module = require('node:module')
const net = require('node:net')
const path = require('node:path')
const { test } = require('node:test')

function loadServices() {
  const root = process.env.COA_DEPS_ROOT || path.resolve(__dirname, '..')
  const fromRoot = Module.createRequire(path.resolve(root, 'package.json'))
  const previousPath = process.env.NODE_PATH
  const previousLoader = require.extensions['.ts']
  const cached = new Set(Object.keys(require.cache))
  try {
    process.env.NODE_PATH = path.join(root, 'node_modules')
    Module._initPaths()
    const ts = fromRoot('typescript')
    require.extensions['.ts'] = (mod, filename) => {
      const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
        fileName: filename,
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2019,
          esModuleInterop: true,
        },
      })
      mod._compile(outputText, filename)
    }
    return {
      ...require('../src/service/CoaApplication.ts'),
      ...require('../src/service/CoaClient.ts'),
      ...require('../src/service/CoaClientPool.ts'),
    }
  } finally {
    if (previousLoader) require.extensions['.ts'] = previousLoader
    else delete require.extensions['.ts']
    if (previousPath === undefined) delete process.env.NODE_PATH
    else process.env.NODE_PATH = previousPath
    Module._initPaths()
    for (const filename of Object.keys(require.cache)) {
      if (!cached.has(filename)) delete require.cache[filename]
    }
  }
}

const { CoaApplication, CoaClient, CoaClientPool } = loadServices()

class TestSocket extends EventEmitter {
  setTimeout(ms) {
    this.timeout = ms
  }
  end(callback) {
    this.ended = true
    callback()
  }
  destroy() {
    this.destroyed = true
  }
  // Unlike emit(), wait for async handlers, including once() wrappers.
  async dispatch(event, ...args) {
    await Promise.all(this.rawListeners(event).map((fn) => fn.apply(this, args)))
  }
}

class CustomClient extends CoaClient {
  events = []
  async onConnect() {
    this.events.push('connect')
  }
  async onOnline(id) {
    this.events.push(['online', id, this.deviceId, this.isOnline])
  }
  async onOffline(id) {
    this.events.push(['offline', id, this.deviceId, this.isOnline])
  }
  async onClose() {
    this.events.push('close')
  }
}

function fixture(Client = CustomClient) {
  const clients = []
  class CustomPool extends CoaClientPool {
    newClient(socket) {
      const client = new Client(socket, `custom-${++this.increment}`, 'Custom')
      clients.push(client)
      return client
    }
  }
  const pool = new CustomPool()
  let accept
  const createServer = net.createServer
  try {
    net.createServer = (listener) => {
      accept = listener
      return new EventEmitter()
    }
    new CoaApplication(pool, 0)
  } finally {
    net.createServer = createServer
  }
  function connect() {
    const socket = new TestSocket()
    accept(socket)
    return socket
  }
  return { pool, clients, connect }
}

function lifecycle(id) {
  return ['connect', ['online', id, id, true], ['offline', id, '', false], 'close']
}

const packet = Buffer.from('hello')

test('custom client goes online on first data and offline on close', async () => {
  const { pool, clients, connect } = fixture()
  const socket = connect()
  await socket.dispatch('data', packet)
  const [client] = clients
  const beforeClose = client.events.slice()
  const list = pool.getList()
  await socket.dispatch('close')
  assert.deepEqual(client.events, lifecycle(''))
  assert.deepEqual(beforeClose, lifecycle('').slice(0, 2))
  assert.deepEqual(list, [{ clientId: client.clientId, deviceId: '', process: 'online' }])
  assert.deepEqual(pool.getList(), [])
})

test('closing without data never constructs a client', async () => {
  const { pool, clients, connect } = fixture()
  const socket = connect()
  await socket.dispatch('close')
  await socket.dispatch('close')
  assert.deepEqual(clients, [])
  assert.deepEqual(pool.getList(), [])
})

test('repeated close does not repeat offline or close hooks', async () => {
  const { pool, clients, connect } = fixture()
  const socket = connect()
  await socket.dispatch('data', packet)
  await socket.dispatch('close')
  await socket.dispatch('close')
  assert.deepEqual(clients[0].events, lifecycle(''))
  assert.deepEqual(pool.getList(), [])
})

test('a device bound by onData owns both callbacks', async () => {
  class DeviceClient extends CustomClient {
    async onData(raw) {
      await this.setDevice({ deviceId: raw.toString() })
    }
  }
  const { pool, clients, connect } = fixture(DeviceClient)
  const socket = connect()
  await socket.dispatch('data', Buffer.from('dev-001'))
  await socket.dispatch('data', Buffer.from('dev-001'))
  assert.equal(pool.getByDeviceId('dev-001'), clients[0])
  await socket.dispatch('close')
  assert.deepEqual(clients[0].events, lifecycle('dev-001'))
  assert.deepEqual(pool.getList(), [])
})

test('concurrent sockets keep independent online state', async () => {
  const { pool, clients, connect } = fixture()
  const a = connect()
  const b = connect()
  await Promise.all([a.dispatch('data', packet), b.dispatch('data', packet)])
  const [first, second] = clients
  assert.notEqual(first.clientId, second.clientId)
  await a.dispatch('close')
  assert.equal(pool.getByClientId(first.clientId), undefined)
  assert.equal(pool.getByClientId(second.clientId), second)
  assert.deepEqual(second.events, lifecycle('').slice(0, 2))
  await b.dispatch('close')
  assert.deepEqual(first.events, lifecycle(''))
  assert.deepEqual(second.events, lifecycle(''))
  assert.deepEqual(pool.getList(), [])
})

test('overlapping first packets and close share one initialization', async () => {
  class PacketClient extends CustomClient {
    packets = []
    async onData(raw) {
      await new Promise((resolve) => setImmediate(resolve))
      this.packets.push(raw.toString())
    }
  }
  const { pool, clients, connect } = fixture(PacketClient)
  const socket = connect()
  await Promise.all([
    socket.dispatch('data', Buffer.from('first')),
    socket.dispatch('data', Buffer.from('second')),
    socket.dispatch('close'),
    socket.dispatch('close'),
  ])
  assert.equal(clients.length, 1)
  assert.deepEqual(clients[0].packets, ['first', 'second'])
  assert.deepEqual(clients[0].events, lifecycle(''))
  assert.deepEqual(pool.getList(), [])
})

function checkRejections(t) {
  const unhandled = []
  const record = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', record)
  t.after(async () => {
    await new Promise((resolve) => setImmediate(resolve))
    process.off('unhandledRejection', record)
    assert.deepEqual(unhandled, [])
  })
}

async function queueTwoPackets(socket) {
  await Promise.all([
    socket.dispatch('data', Buffer.from('first')),
    socket.dispatch('data', Buffer.from('second')),
  ])
}

test('onConnect failure rolls back only its client and stops queued initialization', async (t) => {
  checkRejections(t)
  const failure = new Error('onConnect failed')
  class RejectConnect extends CustomClient {
    async onConnect() {
      await super.onConnect()
      if (this.socket === broken) throw failure
    }
  }
  const { pool, clients, connect } = fixture(RejectConnect)
  const healthy = connect()
  const broken = connect()
  const destroy = t.mock.method(broken, 'destroy')
  await healthy.dispatch('data', packet)
  const before = pool.getList()
  await queueTwoPackets(broken)
  assert.equal(clients.length, 2)
  assert.equal(destroy.mock.callCount(), 1)
  assert.equal(destroy.mock.calls[0].arguments[0], failure)
  assert.deepEqual(pool.getList(), before)
  assert.equal(pool.getByClientId(clients[0].clientId), clients[0])
  await broken.dispatch('close')
  assert.deepEqual(clients[1].events, ['connect', 'close'])
  await healthy.dispatch('close')
  assert.deepEqual(clients[0].events, lifecycle(''))
  assert.deepEqual(pool.getList(), [])
})

test('rollback unbinds a device and preserves the original connection error', async (t) => {
  checkRejections(t)
  const failure = new Error('initialization failed after binding')
  class RejectAfterBinding extends CustomClient {
    async onConnect() {
      await super.onConnect()
      await this.setDevice({ deviceId: 'dev-002' })
      throw failure
    }
    async onClose() {
      await super.onClose()
      throw new Error('rollback hook failed')
    }
  }
  const { pool, clients, connect } = fixture(RejectAfterBinding)
  const socket = connect()
  const destroy = t.mock.method(socket, 'destroy')
  await socket.dispatch('data', packet)
  assert.equal(destroy.mock.callCount(), 1)
  assert.equal(destroy.mock.calls[0].arguments[0], failure)
  assert.deepEqual(pool.getList(), [])
  await socket.dispatch('close')
  assert.deepEqual(clients[0].events, lifecycle('dev-002'))
})

test('a duplicate client ID cannot displace a live connection', async () => {
  class FixedIdPool extends CoaClientPool {
    newClient(socket) {
      return new CustomClient(socket, 'same-id', 'Custom')
    }
  }
  const pool = new FixedIdPool()
  const original = await pool.connect(new TestSocket())
  await assert.rejects(pool.connect(new TestSocket()), /same-id/)
  assert.equal(pool.getByClientId('same-id'), original)
  await pool.close(original)
  assert.deepEqual(pool.getList(), [])
})

test('first onData failure discards queued and later packets until close', async (t) => {
  checkRejections(t)
  const failure = new Error('first packet failed')
  class RejectData extends CustomClient {
    async onData(raw) {
      this.events.push(raw.toString())
      throw failure
    }
  }
  const { pool, clients, connect } = fixture(RejectData)
  const socket = connect()
  const destroy = t.mock.method(socket, 'destroy')
  await queueTwoPackets(socket)
  await socket.dispatch('data', Buffer.from('late'))
  assert.equal(clients.length, 1)
  assert.deepEqual(clients[0].events, ['connect', 'first'])
  assert.equal(destroy.mock.callCount(), 1)
  assert.equal(destroy.mock.calls[0].arguments[0], failure)
  assert.equal(pool.getByClientId(clients[0].clientId), clients[0])
  await socket.dispatch('close')
  await socket.dispatch('close')
  assert.deepEqual(clients[0].events, ['connect', 'first', 'close'])
  assert.deepEqual(pool.getList(), [])
})

for (const hook of ['onOffline', 'onClose']) {
  test(`${hook} rejection cleans up once and is handled at the socket boundary`, async (t) => {
    checkRejections(t)
    const failure = new Error(`${hook} failed`)
    class RejectClose extends CustomClient {
      async [hook](...args) {
        await super[hook](...args)
        throw failure
      }
    }
    const { pool, clients, connect } = fixture(RejectClose)
    const socket = connect()
    await socket.dispatch('data', packet)
    // Real EventEmitter.emit ignores promises returned by close listeners.
    socket.emit('close')
    socket.emit('close')
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(clients[0].events, lifecycle(''))
    assert.deepEqual(pool.getList(), [])
    assert.equal(socket.listenerCount('data'), 0)
    assert.equal(socket.destroyed, undefined)

    // A caller awaiting the pool directly must still see the original error.
    const client = await pool.connect(new TestSocket())
    await client.setDevice({ deviceId: 'dev-003' })
    await assert.rejects(pool.close(client), (error) => error === failure)
    assert.deepEqual(client.events, lifecycle('dev-003'))
    assert.deepEqual(pool.getList(), [])
  })
}

test('when both cleanup hooks reject, the pool propagates the first error', async (t) => {
  checkRejections(t)
  const failure = new Error('offline failed first')
  class RejectBoth extends CustomClient {
    async onOffline(id) {
      await super.onOffline(id)
      throw failure
    }
    async onClose() {
      await super.onClose()
      throw new Error('close failed second')
    }
  }
  const { pool } = fixture(RejectBoth)
  const client = await pool.connect(new TestSocket())
  await client.setDevice({ deviceId: 'dev-004' })
  await assert.rejects(pool.close(client), (error) => error === failure)
  assert.deepEqual(client.events, lifecycle('dev-004'))
  assert.deepEqual(pool.getList(), [])
})

test('sequential pool closes and a later socket close release an anonymous client once', async (t) => {
  checkRejections(t)
  const { pool, clients, connect } = fixture()
  const socket = connect()
  await socket.dispatch('data', packet)
  const [client] = clients
  await pool.close(client)
  assert.deepEqual(client.events, lifecycle(''))
  assert.deepEqual(pool.getList(), [])
  assert.equal(await pool.close(client), undefined)
  await socket.dispatch('close')
  assert.deepEqual(client.events, lifecycle(''))
  assert.deepEqual(pool.getList(), [])
})

test('concurrent pool closes wait for one offline hook without blocking another client', async (t) => {
  checkRejections(t)
  let resume
  const gate = new Promise((resolve) => {
    resume = resolve
  })
  class SlowOffline extends CustomClient {
    async onOffline(id) {
      await super.onOffline(id)
      await gate
    }
  }
  const { pool } = fixture(SlowOffline)
  const client = await pool.connect(new TestSocket())
  const other = await pool.connect(new TestSocket())
  await client.setDevice({ deviceId: 'dev-005' })
  let finished = 0
  const markDone = () => {
    finished++
  }
  const first = pool.close(client).then(markDone)
  const second = pool.close(client).then(markDone)
  const independent = pool.close(other)
  try {
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(finished, 0)
    assert.deepEqual(client.events, lifecycle('dev-005').slice(0, 3))
    assert.equal(pool.getByClientId(client.clientId), client)
    assert.deepEqual(other.events, ['connect', 'close'])
    assert.equal(pool.getByClientId(other.clientId), undefined)
  } finally {
    resume()
  }
  await Promise.all([first, second, independent])
  assert.equal(finished, 2)
  assert.deepEqual(client.events, lifecycle('dev-005'))
  assert.deepEqual(pool.getList(), [])
})

test('concurrent callers see the same close error and later closes do not retry hooks', async (t) => {
  checkRejections(t)
  const failure = new Error('close failed once')
  class RejectClose extends CustomClient {
    async onClose() {
      await super.onClose()
      throw failure
    }
  }
  const { pool } = fixture(RejectClose)
  const client = await pool.connect(new TestSocket())
  await client.setDevice({ deviceId: 'dev-006' })
  await Promise.all([
    assert.rejects(pool.close(client), (error) => error === failure),
    assert.rejects(pool.close(client), (error) => error === failure),
  ])
  assert.deepEqual(pool.getList(), [])
  assert.equal(await pool.close(client), undefined)
  assert.deepEqual(client.events, lifecycle('dev-006'))
  assert.deepEqual(pool.getList(), [])
})

test('closing a stale instance cannot release the new owner of its ID', async (t) => {
  checkRejections(t)
  class ReuseIdPool extends CoaClientPool {
    newClient(socket) {
      return new CustomClient(socket, 'reused', 'Custom')
    }
  }
  const pool = new ReuseIdPool()
  const stale = await pool.connect(new TestSocket())
  await pool.close(stale)
  const current = await pool.connect(new TestSocket())
  await current.setDevice({ deviceId: 'dev-007' })
  await pool.close(stale)
  assert.deepEqual(stale.events, ['connect', 'close'])
  assert.equal(pool.getByClientId('reused'), current)
  assert.deepEqual(current.events, lifecycle('dev-007').slice(0, 2))
  await pool.close(current)
  assert.deepEqual(current.events, lifecycle('dev-007'))
  assert.deepEqual(pool.getList(), [])
})
