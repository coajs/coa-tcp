import { echo } from 'coa-echo'
import { _ } from 'coa-helper'
import { Socket } from 'net'
import { CoaClient } from './CoaClient'

export class CoaClientPool<T extends CoaClient> {
  protected className: string
  protected clients: { [id: string]: T } = {}
  protected increment = 10001
  private readonly releasing = new WeakMap<T, Promise<void>>()

  constructor(className = 'CoaClient') {
    this.className = className
  }

  // 生成新的客户端
  newClient(socket: Socket): T {
    return new CoaClient(
      socket,
      `client-${++this.increment}`,
      this.className
    ) as T
  }

  // 连接
  async connect(socket: Socket) {
    const client = this.newClient(socket)
    const { clientId } = client
    if (this.clients[clientId]) throw new Error(`重复的客户端 ID: ${clientId}`)
    this.clients[clientId] = client
    try {
      await client.onConnect()
      echo.log('%s已连接: %s', this.className, clientId)
      return client
    } catch (error) {
      // 应用层尚未拿到 client，在这里回滚 onConnect 可能已绑定的设备。
      try {
        await this.release(client, clientId)
      } catch (closeError) {
        echo.error('%s连接回滚失败: %s', clientId, closeError)
      }
      throw error
    }
  }

  // 关闭连接
  async close(client: T) {
    await this.release(client, client.clientId)
  }

  private release(client: T, clientId: string) {
    if (this.clients[clientId] !== client) return Promise.resolve()
    const pending = this.releasing.get(client)
    if (pending) return pending

    // 先登记任务，再执行钩子，避免同一实例重复下线或提前关闭。
    const task = Promise.resolve().then(() => this.finishRelease(client, clientId))
    this.releasing.set(client, task)
    return task
  }

  private async finishRelease(client: T, clientId: string) {
    const errors: unknown[] = []
    try {
      await client.setDevice({ deviceId: '' })
    } catch (error) {
      errors.push(error)
    }

    // 下线通知失败也要让客户端释放资源，并保留最先发生的错误。
    try {
      await client.onClose()
    } catch (error) {
      errors.push(error)
    } finally {
      this.releasing.delete(client)
      if (this.clients[clientId] === client) {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete this.clients[clientId]
      }
    }
    if (errors.length > 1) echo.error('%s关闭回调失败: %s', clientId, errors[1])
    if (errors.length) throw errors[0]
    echo.log('%s断开连接: ', this.className, clientId)
  }

  // 通过clintId获得Client对象
  getByClientId(clientId: string) {
    return this.clients[clientId] || undefined
  }

  // 通过deviceId获得Client对象
  getByDeviceId(deviceId: string) {
    return _.find(this.clients, (v) => v.deviceId === deviceId)
  }

  // 获取Client列表
  getList() {
    return _.map(this.clients, (v) => {
      const deviceId = v.deviceId
      const clientId = v.clientId
      const process = v.isWorking
        ? 'working'
        : v.isOnline
        ? 'online'
        : 'offline'
      return { deviceId, clientId, process }
    })
  }
}
