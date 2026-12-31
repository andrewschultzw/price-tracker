import { useState } from 'react'
import { deleteTracker } from '../api'
import type { HttpError } from '../api'
import type { Tracker } from '../types'
import { errorText } from './error-text'

/** The question before an item is deleted, the same everywhere. */
function deleteQuestion(tracker: Tracker): string {
  const stopped = tracker.status === 'paused' || tracker.status === 'purchased'
  return [
    `Delete "${tracker.name}"?`,
    "This can't be undone. Its price history is deleted too, and so is anything you recorded as bought for it.",
    ...(stopped ? [] : ["If you only want us to stop checking it, pause it instead: Pause is under More tools, on the item's page."]),
  ].join('\n\n')
}

/**
 * Deleting an item from its card or its page: asks first, runs once at a
 * time, and logs a failure (`failed`, for the place to show, until the next
 * press or until the item changes). An item that is gone already, deleted in
 * another tab, counts as deleted.
 */
export function useDeleteItem(tracker: Tracker | null, where: 'tracker card' | 'tracker detail', onDeleted: () => void) {
  const [deleting, setDeleting] = useState(false)
  const [failed, setFailed] = useState(false)
  const version = `${tracker?.last_checked_at} ${tracker?.updated_at}`
  const [seen, setSeen] = useState(version)
  if (version !== seen) {
    setSeen(version)
    setFailed(false)
  }

  const remove = async () => {
    if (!tracker || deleting) return
    setFailed(false)
    if (!confirm(deleteQuestion(tracker))) return
    setDeleting(true)
    try {
      await deleteTracker(tracker.id)
    } catch (err) {
      if ((err as HttpError).status !== 404) {
        setDeleting(false)
        const reason = errorText(err)
        // On its way to the sign-in page: no failure to show meanwhile.
        if (reason === null) return
        console.error(`${where}: delete failed`, { trackerId: tracker.id, error: reason })
        setFailed(true)
        return
      }
    }
    // Still "deleting": the card or page is about to go.
    onDeleted()
  }

  return { deleting, failed, remove }
}

export const DELETE_FAILED = "Couldn't delete this item. Try again."
