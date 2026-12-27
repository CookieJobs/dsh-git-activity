import { handleRequest } from './app.js'

export default {
  async fetch(request, env, _ctx) {
    return handleRequest(request, env)
  },
}
