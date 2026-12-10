// The pinned PowerSync service hardcodes a wildcard bind. Restrict its child process.
const { Server } = require('node:net')
const listen = Server.prototype.listen
Server.prototype.listen = function (options, ...args) {
  if (options?.host === '0.0.0.0') options = { ...options, host: '127.0.0.1' }
  return listen.call(this, options, ...args)
}
