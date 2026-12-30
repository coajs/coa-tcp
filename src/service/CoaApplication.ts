import { echo } from 'coa-echo'
import { _ } from 'coa-helper'
import { createServer, Server, Socket } from 'net'
import { CoaClient } from './CoaClient'
import { CoaClientPool } from './CoaClientPool'

export class CoaApplication<T extends CoaClient> {
  private readonly listenPort: number
  private readonly clientPool: CoaClientPool<T>
  private readonly tcpServer: Server

  constructor(clientPool: CoaClientPool<T>, listenPort: number) {
    this.clientPool = clientPool
    this.listenPort = listenPort
    this.tcpServer = createServer((socket) => this.connectionListener(socket))
  }

  // 监听
  start() {
    this.tcpServer.listen(this.listenPort, () => {
      echo.cyan('[TCP] Listening on port ' + this.listenPort)
    })
  }

  // 监听连接事件
  private connectionListener(socket: Socket) {
    let client: T | undefined
    let pending = Promise.resolve()

    // 只有首次收到数据，才开始初始化一个客户端
    const receive = async (raw: Buffer) => {
      if (client) return client.onData(raw)
      client = await this.clientPool.connect(socket)
      await client.onData(raw)

      // 先让 onConnect 和首包处理绑定设备。setDevice 会更新 live。
      // 未管理设备的连接以空设备号上线，不把连接 ID 当作设备 ID。
      if (!client.deviceId && !client.isOnline && client.live === 0) {
        client.isOnline = true
        client.live = _.now()
        await client.onOnline('')
      }
    }

    // 同一连接按收到的顺序处理，避免首包重入或在初始化完成前关闭。
    let failed = false
    const onData = (raw: Buffer) => {
      pending = pending
        .then(() => {
          // 移除监听器不能取消已入队的数据，因此在执行时再检查一次。
          if (!failed) return receive(raw)
        })
        .catch((error) => {
          failed = true
          socket.off('data', onData)
          socket.destroy(error)
        })
      return pending
    }
    socket.on('data', onData)
    socket.once('close', async () => {
      socket.off('data', onData)
      try {
        await pending
        if (client) await this.clientPool.close(client)
      } catch (error) {
        // socket 已关闭，EventEmitter 不会等待异步监听器的返回值。
        echo.error('%s关闭失败: %s', client?.clientId, error)
      }
    })
    socket.on('error', _.noop)
    // 如果超过30秒没有任何响应，则断开连接
    socket.on('timeout', () => socket.end(() => socket.destroy()))
    socket.setTimeout(30 * 1000)
  }
}
