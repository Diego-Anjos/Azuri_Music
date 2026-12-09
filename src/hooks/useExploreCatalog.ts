import { useEffect, useState } from 'react'
import { useAuth } from '../contexts/AuthContext'
import {
  loadExploreCatalog,
  type ExploreCatalog,
} from '../services/exploreCatalog'

const EMPTY_CATALOG: ExploreCatalog = {
  tracks: [],
  releases: [],
  studioTrackCount: 0,
  studioReleaseCount: 0,
}

export function useExploreCatalog() {
  const { isAuthenticated, isInitializing } = useAuth()
  const [catalog, setCatalog] = useState<ExploreCatalog>(EMPTY_CATALOG)
  const [isLoading, setIsLoading] = useState(true)
  const asGuest = !isAuthenticated

  useEffect(() => {
    if (isInitializing) return
    let cancelled = false
    setIsLoading(true)
    void loadExploreCatalog({ asGuest }).then((result) => {
      if (cancelled) return
      setCatalog(result)
      setIsLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [asGuest, isInitializing])

  return { ...catalog, isLoading }
}
