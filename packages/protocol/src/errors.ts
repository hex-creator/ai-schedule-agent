export abstract class AgentError extends Error {
  abstract readonly code: string

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = new.target.name
  }
}

export class AgentConnectionError extends AgentError {
  readonly code = "AGENT_CONNECTION_ERROR"
}

export class ProtocolError extends AgentError {
  readonly code = "PROTOCOL_ERROR"
}

export class RemoteCommandError extends AgentError {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}
