import { loginSaveResults } from '../../telemetry/claude-login-save'
import type { Socket } from 'node:net'
import type { ConnectedDaemonClient } from '../server/daemon-client-connections'
import type { DaemonRequest } from '../protocol/daemon-rpc-contract'
import {
  PROVIDER_RELAY_REQUEST_TYPES,
  RELAY_ACKS_MAX,
  RELAY_LIST_NAMED_MAX,
  type ProviderRelayRequest
} from '../protocol/daemon-provider-relay-protocol'
import { jsonObject } from '#shared/json-stream/json-value-property'
import { readProviderRelayErrorCode } from '../protocol/provider-relay-error'
import { errorMessage } from '#shared/errors/error-message'
import type { ProviderRelayHost } from './provider-relay-host'
import { answerToolRelayFrontRequest } from '../tool-relay-front/daemon-tool-relay-front-requests'

function isRelayRequest(request: DaemonRequest): request is ProviderRelayRequest {
  return PROVIDER_RELAY_REQUEST_TYPES.has(request.type)
}

/** A listing's named relays (an older app names none, and hears every relay). */
function namedRelays(relayIds: unknown): string[] | undefined {
  return Array.isArray(relayIds)
    ? relayIds.filter((id): id is string => typeof id === 'string').slice(0, RELAY_LIST_NAMED_MAX)
    : undefined
}

/** Undefined leaves every other request to the router. */
export function answerProviderRelayRequest(
  request: DaemonRequest,
  client: ConnectedDaemonClient | undefined,
  socket: Socket,
  relays: ProviderRelayHost
): Promise<unknown> | undefined {
  if (!isRelayRequest(request)) {
    return answerToolRelayFrontRequest(request, client, socket, relays.toolRelayFront)
  }
  if (!client?.authenticatedPairEstablished || client.controlSocket !== socket) {
    return Promise.reject(new Error('Relay host unavailable'))
  }
  const { clientId } = client
  const payload: Record<string, unknown> =
    'payload' in request && typeof request.payload === 'object' && request.payload !== null
      ? { ...request.payload }
      : {}
  const relayId = payload.relayId
  // Which daemon start answers, echoed so a client never reads it from a reconnect's newer hello.
  const instance = relays.daemonInstance ? { daemonInstance: relays.daemonInstance } : {}
  switch (request.type) {
    case 'relaySpawn':
    case 'relayAttach':
    case 'relayWrite':
      return Promise.reject(
        new Error('Provider relay execution is disabled. Open a Herdr session.')
      )
    case 'relayAck':
      return Promise.resolve(relays.ack(clientId, relayId, payload.seq, payload.keepFrom, payload))
    case 'relayAcks':
      return Promise.resolve(ackEach(relays, clientId, payload.acks))
    case 'relayClose':
      if (payload.finishedOn !== undefined) {
        if (!relays.daemonInstance || payload.finishedOn !== relays.daemonInstance) {
          return Promise.resolve({ closed: false })
        }
        return relays
          .close(relayId, payload.grace, true)
          .then((closed) => ({ closed, relayId, ...instance }))
      }
      return relays
        .close(relayId, payload.grace, false, payload.waitForLogin === true)
        .then((closed) => ({ closed }))
    case 'relayList':
      return Promise.resolve({
        ...relays.list(
          namedRelays(payload.relayIds),
          payload.chatKeys,
          payload.spawnFenceProof === true,
          clientId
        ),
        ...instance,
        ...(payload.saves === true &&
          loginSaveResults.length && { loginSaves: loginSaveResults.splice(0) }),
        listsChats: true,
        closesFinishedRelays: true
      })
    case 'relayDetach':
      return relays.detach(clientId, relayId, payload.policy).then(() => ({}))
  }
}

/** Each ack on its own: one refused (its relay gone or taken over) doesn't fail the rest. */
function ackEach(
  relays: ProviderRelayHost,
  clientId: string,
  acks: unknown
): { results: unknown[] } {
  if (!Array.isArray(acks) || acks.length > RELAY_ACKS_MAX) {
    throw new Error('Invalid relay acks')
  }
  return {
    results: acks.map((ack: unknown) => {
      const fields = jsonObject(ack) ?? {}
      try {
        return relays.ack(clientId, fields.relayId, fields.seq, fields.keepFrom, fields)
      } catch (error) {
        return { error: errorMessage(error), relayErrorCode: readProviderRelayErrorCode(error) }
      }
    })
  }
}
