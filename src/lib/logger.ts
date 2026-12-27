type LogFields = Record<string, unknown>
type LogLevel = 'info' | 'warn' | 'error'

function writeLog(level: LogLevel, message: string, fields: LogFields = {}): void {
  const entry = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    message,
    ...fields,
  })

  console[level](entry)
}

export const logger = {
  info: (message: string, fields?: LogFields) => writeLog('info', message, fields),
  warn: (message: string, fields?: LogFields) => writeLog('warn', message, fields),
  error: (message: string, fields?: LogFields) => writeLog('error', message, fields),
}
