import { Server } from 'node:net'

// PowerSync 1.29.1 binds to 0.0.0.0 with no config override. Restrict its test process to loopback.
const listen = Server.prototype.listen
Server.prototype.listen = function (options, ...args) {
  return listen.call(this, options?.host === '0.0.0.0' ? { ...options, host: '127.0.0.1' } : options, ...args)
}
