import { handleRequest } from '../src/app.js'

export async function onRequest(context) {
  return handleRequest(context.request, context.env)
}
