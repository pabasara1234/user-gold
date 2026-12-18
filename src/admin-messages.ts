export type AdminMessage = {
  id: string
  text: string
  createdAt: number
  createdBy: string
}

export function isAdminMessage(id: string, value: unknown): value is Omit<AdminMessage, 'id'> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const message = value as Record<string, unknown>
  return id.length > 0
    && typeof message.text === 'string'
    && message.text.trim().length > 0
    && message.text.length <= 1000
    && typeof message.createdAt === 'number'
    && Number.isFinite(message.createdAt)
    && message.createdAt > 0
    && typeof message.createdBy === 'string'
    && message.createdBy.length > 0
}
