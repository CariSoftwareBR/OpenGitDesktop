import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import type { UpdateStatus } from '../../../shared/updates'
import type { Messages } from '../../../shared/i18n'

/** Main's update status, kept current; the setter is for a check made from the screen itself. */
export function useUpdateStatus(): [UpdateStatus, Dispatch<SetStateAction<UpdateStatus>>] {
  const [status, setStatus] = useState<UpdateStatus>({ state: 'idle' })

  useEffect(() => {
    // An event that arrives before the first read is newer than its answer.
    let superseded = false
    void window.api.app.getUpdateStatus().then((current) => {
      if (!superseded) setStatus(current)
    })
    const unsubscribe = window.api.app.onUpdateStatus((next) => {
      superseded = true
      setStatus(next)
    })
    return () => {
      superseded = true
      unsubscribe()
    }
  }, [])

  return [status, setStatus]
}

export function updateStatusLabel(t: Messages['about'], status: UpdateStatus): string | null {
  switch (status.state) {
    case 'available':
      return t.badgeAvailable(status.version)
    case 'downloading':
      return t.badgeDownloading(Math.max(0, Math.min(100, Math.round(status.percent))))
    case 'downloaded':
      return t.badgeReady(status.version)
    default:
      return null
  }
}
