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
