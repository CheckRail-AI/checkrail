import { getApiUrl } from './utils'

export async function downloadInventoryCsv(deviceId: string, hostname: string) {
  const res = await fetch(`${getApiUrl()}/v1/devices/${deviceId}/inventory.csv`, {
    credentials: 'include',
  })
  if (!res.ok) throw new Error('Export failed')
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${hostname}-inventory.csv`
  a.click()
  URL.revokeObjectURL(url)
}
