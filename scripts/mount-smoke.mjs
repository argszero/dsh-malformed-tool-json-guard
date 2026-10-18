#!/usr/bin/env node
/**
 * Mount the plugin on a real cordis context, the way a loader entry would.
 *
 * The unit tests call the listeners directly; this proves the module a loader
 * receives is the module that mounts: a default export carrying `name` and
 * `apply`, an `apply` that registers on the real context without throwing, the
 * two events it claims, the options each listener needs, and a read-only view
 * that answers afterward.
 */
import { Context } from '@deepseek-ai/cordis'
import plugin from '../lib/index.js'

const ctx = new Context()

const registrations = []
const realOn = ctx.on.bind(ctx)
ctx.on = (event, listener, options) => {
  registrations.push({ event, options })
  return realOn(event, listener, options)
}

if (typeof plugin.apply !== 'function') throw new Error('the default export carries no apply')
if ('inject' in plugin) throw new Error('the plugin declares inject but reads no service')

plugin.apply(ctx, {})

const events = registrations.map(entry => entry.event)
if (JSON.stringify(events) !== JSON.stringify(['agent/assistant-stream', 'agent/request-error'])) {
  throw new Error(`listeners registered on ${JSON.stringify(events)}`)
}
if (JSON.stringify(registrations[0].options) !== JSON.stringify({ global: true })) {
  throw new Error(`the frame listener options are ${JSON.stringify(registrations[0].options)}`)
}
if (JSON.stringify(registrations[1].options) !== JSON.stringify({ global: true, prepend: true })) {
  throw new Error(`the error listener options are ${JSON.stringify(registrations[1].options)}`)
}

const service = ctx.get('malformedToolJsonGuard')
const snapshot = service.snapshot()
if (snapshot.mode !== 'guard' || snapshot.maxRetries !== 1) {
  throw new Error(`unexpected snapshot ${JSON.stringify(snapshot)}`)
}

console.log(`mounted: ${plugin.name} inject: ${JSON.stringify(plugin.inject ?? [])}`)
console.log(`listeners: ${JSON.stringify(registrations)}`)
console.log(`snapshot: ${JSON.stringify({ ...snapshot, blindSpots: snapshot.blindSpots.length })}`)

const off = new Context()
const offRegistrations = []
const offOn = off.on.bind(off)
off.on = (event, listener, options) => {
  offRegistrations.push({ event })
  return offOn(event, listener, options)
}
plugin.apply(off, { mode: 'off' })
if (offRegistrations.length !== 0) throw new Error('off mode registered a listener')
if (off.get('malformedToolJsonGuard').snapshot().mode !== 'off') throw new Error('off mode answered no snapshot')
console.log('off mode: no listener, snapshot available')
