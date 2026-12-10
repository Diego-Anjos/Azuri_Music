import {
  AlertTriangle,
  AtSign,
  Camera,
  Check,
  FileText,
  Image as ImageIcon,
  ImagePlus,
  Loader2,
  MapPin,
  Pencil,
  Play,
  Shuffle,
  Trash2,
  Upload,
  User,
  UserCog,
  X,
  type LucideIcon,
} from 'lucide-react'
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { CoverImage } from '../components/CoverImage'
import { EditReleaseModal } from '../components/EditReleaseModal'
import { Pagination, getPageSlice } from '../components/Pagination'
import { PlaylistCover } from '../components/PlaylistCover'
import {
  getUserReleases as getLocalUserReleases,
  incrementTrackPlays,
  subscribeReleasesUpdates,
  userTrackToPlayerTrack,
  type UserRelease,
} from '../services/creatorService'
import {
  deleteRelease,
  getUserReleases as fetchUserReleases,
} from '../services/releasesService'
import { useAuth } from '../contexts/AuthContext'
import { cleanUsername, getAppwriteErrorMessage } from '../lib/appwrite'
import {
  getAccountDeleteConfirmPhrase,
  isAccountDeleteConfirmation,
} from '../services/accountService'
import {
  checkAvailability,
  getUsernameFormatError,
} from '../services/authAvailabilityService'
import type {
  FollowingArtist,
  LikedTrackEntry,
  UserPlaylist,
} from '../services/libraryStorage'
import {
  getAccountIntentLabel,
  getProfileStats,
  getUserProfile,
  subscribeProfileUpdates,
  type UserProfile,
  type UserProfileStats,
} from '../services/userProfileService'
import {
  getRandomMusicCover,
  resolveProfileBannerUrl,
} from '../constants/defaultCovers'
import { usePlayerStore, type PlayerTrack } from '../store/usePlayerStore'
import { showToast } from '../components/AzuriToast'
import { formatHandle, getPublicNick } from '../utils/userIdentity'

const ICON_STROKE = 1.5

/** Listas de faixas (Curtidas / Lançamentos). */
const TRACK_PAGE_SIZE = 10
/** Grades de cards (Playlists / Seguindo) — múltiplo do grid. */
const GRID_PAGE_SIZE = 12

/** Prévias da Visão Geral (sem paginação). */
const OVERVIEW_RELEASES_PREVIEW = 3
const OVERVIEW_PLAYLISTS_PREVIEW = 4
const OVERVIEW_LIKED_PREVIEW = 5
const OVERVIEW_FOLLOWING_PREVIEW = 6

type ProfileTab =
  | 'overview'
  | 'releases'
  | 'playlists'
  | 'liked'
  | 'following'

const TABS: { id: ProfileTab; label: string }[] = [
  { id: 'overview', label: 'Visão Geral' },
  { id: 'releases', label: 'Lançamentos' },
  { id: 'playlists', label: 'Playlists' },
  { id: 'liked', label: 'Curtidas' },
  { id: 'following', label: 'Seguindo' },
]

export function Profile() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const playTrack = usePlayerStore((state) => state.playTrack)
  const { user, profile: authProfile } = useAuth()
  const tabsBarRef = useRef<HTMLDivElement | null>(null)

  const [profile, setProfile] = useState<UserProfile>(
    () => authProfile ?? getUserProfile(),
  )
  const [stats, setStats] = useState<UserProfileStats>(() => getProfileStats())
  const [releases, setReleases] = useState<UserRelease[]>(() =>
    getLocalUserReleases(),
  )
  const [releasesLoading, setReleasesLoading] = useState(false)
  const [deletingReleaseId, setDeletingReleaseId] = useState<string | null>(null)
  const [editingRelease, setEditingRelease] = useState<UserRelease | null>(null)
  const [activeTab, setActiveTab] = useState<ProfileTab>('overview')
  const [currentPage, setCurrentPage] = useState(1)
  const [editOpen, setEditOpen] = useState(false)
  const [bannerBroken, setBannerBroken] = useState(false)

  const bannerSrc = useMemo(
    () => resolveProfileBannerUrl(profile.bannerUrl, profile.userId),
    [profile.bannerUrl, profile.userId],
  )
  const viewerId = user?.$id?.trim() ?? ''
  const isOwnProfile =
    Boolean(viewerId) && (!profile.userId || profile.userId === viewerId)
  const publicHandle = formatHandle(profile)
  const privateName = profile.name.trim()

  useEffect(() => {
    setBannerBroken(false)
  }, [bannerSrc])

  useEffect(() => {
    setProfile(authProfile)
  }, [authProfile])

  useEffect(() => {
    return subscribeProfileUpdates(() => {
      setProfile(getUserProfile())
      setStats(getProfileStats())
    })
  }, [])

  useEffect(() => {
    return subscribeReleasesUpdates(() => {
      setReleases(getLocalUserReleases())
    })
  }, [])

  useEffect(() => {
    const userId = user?.$id?.trim()
    if (!userId) {
      setReleases(getLocalUserReleases())
      return
    }

    let cancelled = false
    setReleasesLoading(true)
    void fetchUserReleases(userId)
      .then((remote) => {
        if (!cancelled) setReleases(remote)
      })
      .catch((error) => {
        console.warn('[Azuri] Falha ao carregar lançamentos remotos:', error)
        if (!cancelled) setReleases(getLocalUserReleases())
      })
      .finally(() => {
        if (!cancelled) setReleasesLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [user?.$id])

  useEffect(() => {
    const tab = searchParams.get('tab')
    if (
      tab === 'releases' ||
      tab === 'playlists' ||
      tab === 'liked' ||
      tab === 'following' ||
      tab === 'overview'
    ) {
      setActiveTab(tab)
    }
  }, [searchParams])

  /** Ao trocar de aba, sempre volta para a página 1. */
  useEffect(() => {
    setCurrentPage(1)
  }, [activeTab])

  /** Se a última página ficar vazia (descurtir / deixar de seguir), recua. */
  useEffect(() => {
    if (activeTab === 'overview') return

    const totalItems =
      activeTab === 'releases'
        ? releases.length
        : activeTab === 'playlists'
          ? stats.playlists.length
          : activeTab === 'liked'
            ? stats.likedTracks.length
            : stats.following.length

    const pageSize =
      activeTab === 'playlists' || activeTab === 'following'
        ? GRID_PAGE_SIZE
        : TRACK_PAGE_SIZE

    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize))
    if (currentPage > totalPages) {
      setCurrentPage(totalPages)
    }
  }, [
    activeTab,
    currentPage,
    releases.length,
    stats.playlists.length,
    stats.likedTracks.length,
    stats.following.length,
  ])

  const releasesPage = getPageSlice(releases, currentPage, TRACK_PAGE_SIZE)
  const playlistsPage = getPageSlice(
    stats.playlists,
    currentPage,
    GRID_PAGE_SIZE,
  )
  const likedPage = getPageSlice(
    stats.likedTracks,
    currentPage,
    TRACK_PAGE_SIZE,
  )
  const followingPage = getPageSlice(
    stats.following,
    currentPage,
    GRID_PAGE_SIZE,
  )

  function selectTab(tab: ProfileTab) {
    setActiveTab(tab)
  }

  function handlePageChange(page: number) {
    setCurrentPage(page)
    tabsBarRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  function playReleaseTrack(release: UserRelease, trackId: string) {
    const queue: PlayerTrack[] = release.tracks.map((track) =>
      userTrackToPlayerTrack(track, release),
    )
    const selected = queue.find((track) => track.id === trackId) ?? queue[0]
    if (!selected) return
    incrementTrackPlays(release.id, selected.id)
    void playTrack(selected, queue)
  }

  async function handleDeleteRelease(releaseId: string) {
    const confirmed = window.confirm(
      'Excluir este lançamento? Capas e áudios no Storage também serão removidos.',
    )
    if (!confirmed) return

    setDeletingReleaseId(releaseId)
    try {
      await deleteRelease(releaseId)
      setReleases((prev) => prev.filter((item) => item.id !== releaseId))
      showToast({
        title: 'Lançamento excluído',
        variant: 'success',
      })
    } catch (error) {
      showToast({
        title: 'Falha ao excluir',
        subtitle: getAppwriteErrorMessage(
          error,
          'Não foi possível excluir o lançamento.',
        ),
        variant: 'error',
      })
    } finally {
      setDeletingReleaseId(null)
    }
  }

  useEffect(() => {
    if (searchParams.get('edit') === 'true') {
      setEditOpen(true)
    }
  }, [searchParams])

  function openEdit() {
    setEditOpen(true)
    setSearchParams({ edit: 'true' }, { replace: true })
  }

  function closeEdit() {
    setEditOpen(false)
    if (searchParams.get('edit')) {
      setSearchParams({}, { replace: true })
    }
  }

  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-x-clip bg-[#060d15] pb-[calc(10rem+env(safe-area-inset-bottom))] md:pb-28">
      <div className="relative flex w-full flex-col justify-end overflow-hidden bg-[#060d15] pt-28 sm:min-h-72 sm:pt-2 md:min-h-80 md:pt-4">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-44 overflow-hidden sm:inset-0 sm:h-auto">
          {!bannerBroken ? (
            <img
              src={bannerSrc}
              alt=""
              onError={() => setBannerBroken(true)}
              className="absolute inset-0 h-full w-full scale-105 object-cover object-center"
            />
          ) : (
            <div className="absolute inset-0 bg-gradient-to-br from-cyan-950 via-slate-900 to-[#060d15]" />
          )}
          <div className="absolute inset-0 bg-gradient-to-t from-[#060d15] via-[#060d15]/60 to-transparent" />
        </div>

        <div className="relative z-10 flex w-full min-w-0 flex-col items-start gap-3 px-4 pb-4 text-left sm:flex-row sm:items-end sm:gap-6 md:px-8 md:pb-6">
          <img
            src={profile.avatarUrl}
            alt={publicHandle}
            className="h-24 w-24 shrink-0 rounded-full bg-[#111827] object-cover shadow-2xl ring-4 ring-[#0B0F19] sm:h-32 sm:w-32"
          />

          <div className="w-full min-w-0 flex-1">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <span className="rounded-full border border-cyan-500/30 bg-[#111827]/80 px-3 py-1 text-xs font-bold uppercase tracking-wider text-cyan-400 backdrop-blur-sm">
                {getAccountIntentLabel(profile.accountIntent)}
              </span>
            </div>

            <h1 className="mb-1 break-words text-2xl font-bold tracking-tight text-white [overflow-wrap:anywhere] sm:text-3xl md:text-4xl">
              {publicHandle}
            </h1>
            {isOwnProfile && privateName && privateName !== getPublicNick(profile) && (
              <p className="mb-2 break-words text-xs text-[#94A3B8]">
                {privateName}
                <span className="text-[#94A3B8]/70"> · visível só para você</span>
              </p>
            )}
            <p className="mb-4 flex min-w-0 items-center gap-1.5 text-sm text-[#94A3B8]">
              <MapPin className="h-3.5 w-3.5 shrink-0" strokeWidth={ICON_STROKE} />
              <span className="truncate">{profile.location}</span>
            </p>

            <button
              type="button"
              onClick={openEdit}
              className="shrink-0 rounded-full border border-white/15 px-5 py-2 text-sm font-semibold text-white transition-colors hover:border-cyan-400 hover:text-cyan-300"
            >
              Editar Perfil
            </button>
          </div>
        </div>
      </div>

      <div className="mx-auto min-w-0 max-w-[1600px] space-y-8 px-4 py-6 md:px-8 md:py-8">
        {profile.bio && (
          <p className="max-w-3xl break-words text-sm leading-relaxed text-[#94A3B8]">
            {profile.bio}
          </p>
        )}

        {profile.favoriteGenres.length > 0 && (
          <div className="flex max-w-3xl flex-wrap gap-2">
            {profile.favoriteGenres.map((genre) => (
              <span
                key={genre}
                className="rounded-full border border-cyan-400/30 bg-cyan-400/10 px-3 py-1 text-xs font-medium text-cyan-300"
              >
                {genre}
              </span>
            ))}
          </div>
        )}

        <section className="grid grid-cols-2 gap-3 sm:grid-cols-4 md:grid-cols-4">
          <StatCard label="Playlists Públicas" value={stats.playlistsCount} />
          <StatCard label="Músicas Curtidas" value={stats.likedTracksCount} />
          <StatCard label="Seguindo" value={stats.followingCount} />
          <StatCard label="Seguidores" value={stats.followersCount} />
        </section>

        <div
          ref={tabsBarRef}
          className="no-scrollbar -mx-2 flex flex-nowrap gap-2 overflow-x-auto border-b border-white/10 px-2 py-3 scroll-mt-20"
        >
          {TABS.map((tab) => {
            const isActive = activeTab === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => selectTab(tab.id)}
                className={`shrink-0 rounded-full px-4 py-2 text-sm font-medium transition-colors ${
                  isActive
                    ? 'bg-cyan-400 font-bold text-[#0B0F19]'
                    : 'text-[#94A3B8] hover:bg-white/5 hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            )
          })}
        </div>

        {/* ——— Visão Geral: prévias limitadas + Ver tudo (sem paginação) ——— */}
        {activeTab === 'overview' && (
          <>
            <section>
              <div className="mb-4 flex items-end justify-between gap-3">
                <h2 className="text-xl font-bold text-white">Lançamentos</h2>
                {releases.length > 0 && (
                  <button
                    type="button"
                    onClick={() => selectTab('releases')}
                    className="text-xs font-semibold uppercase tracking-wide text-[#94A3B8] hover:text-cyan-400"
                  >
                    Ver tudo
                  </button>
                )}
              </div>

              {releasesLoading && releases.length === 0 ? (
                <div className="flex items-center gap-2 text-sm text-[#94A3B8]">
                  <Loader2 className="h-4 w-4 animate-spin" strokeWidth={ICON_STROKE} />
                  A carregar lançamentos…
                </div>
              ) : releases.length === 0 ? null : (
                <div className="space-y-4">
                  {releases.slice(0, OVERVIEW_RELEASES_PREVIEW).map((release) => (
                    <ReleaseCard
                      key={release.id}
                      release={release}
                      onPlayTrack={playReleaseTrack}
                      onEdit={isOwnProfile ? setEditingRelease : undefined}
                      onDelete={handleDeleteRelease}
                      deleting={deletingReleaseId === release.id}
                    />
                  ))}
                </div>
              )}
            </section>

            <section>
              <div className="mb-4 flex items-end justify-between gap-3">
                <h2 className="text-xl font-bold text-white">Playlists</h2>
                {stats.playlists.length > 0 && (
                  <button
                    type="button"
                    onClick={() => selectTab('playlists')}
                    className="text-xs font-semibold uppercase tracking-wide text-[#94A3B8] hover:text-cyan-400"
                  >
                    Ver tudo
                  </button>
                )}
              </div>

              {stats.playlists.length === 0 ? (
                <EmptyState message="Você ainda não criou playlists." />
              ) : (
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 md:max-lg:grid-cols-3 lg:grid-cols-4">
                  {stats.playlists
                    .slice(0, OVERVIEW_PLAYLISTS_PREVIEW)
                    .map((playlist) => (
                      <PlaylistCardLink key={playlist.id} playlist={playlist} />
                    ))}
                </div>
              )}
            </section>

            <section>
              <div className="mb-4 flex items-end justify-between gap-3">
                <h2 className="text-xl font-bold text-white">Curtidas</h2>
                {stats.likedTracks.length > 0 && (
                  <button
                    type="button"
                    onClick={() => selectTab('liked')}
                    className="text-xs font-semibold uppercase tracking-wide text-[#94A3B8] hover:text-cyan-400"
                  >
                    Ver tudo
                  </button>
                )}
              </div>

              {stats.likedTracks.length === 0 ? (
                <EmptyState message="Nenhuma música curtida ainda." />
              ) : (
                <ul className="space-y-1">
                  {stats.likedTracks
                    .slice(0, OVERVIEW_LIKED_PREVIEW)
                    .map((track, index) => (
                      <LikedTrackRow
                        key={track.id}
                        track={track}
                        index={index}
                        onPlay={() =>
                          void playTrack(
                            track,
                            stats.likedTracks,
                          )
                        }
                      />
                    ))}
                </ul>
              )}
            </section>

            <section>
              <div className="mb-4 flex items-end justify-between gap-3">
                <h2 className="text-xl font-bold text-white">Seguindo</h2>
                {stats.following.length > 0 && (
                  <button
                    type="button"
                    onClick={() => selectTab('following')}
                    className="text-xs font-semibold uppercase tracking-wide text-[#94A3B8] hover:text-cyan-400"
                  >
                    Ver tudo
                  </button>
                )}
              </div>

              {stats.following.length === 0 ? (
                <EmptyState message="Você ainda não segue nenhum artista." />
              ) : (
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 md:max-lg:grid-cols-3 lg:grid-cols-6">
                  {stats.following
                    .slice(0, OVERVIEW_FOLLOWING_PREVIEW)
                    .map((artist) => (
                      <FollowingArtistCard
                        key={artist.id}
                        artist={artist}
                        onOpen={() =>
                          navigate(`/artist/${artist.id}`, {
                            state: { artistName: artist.name },
                          })
                        }
                      />
                    ))}
                </div>
              )}
            </section>
          </>
        )}

        {/* ——— Lançamentos (paginado) ——— */}
        {activeTab === 'releases' && (
          <section>
            <div className="mb-4 flex items-end justify-between gap-3">
              <h2 className="text-xl font-bold text-white">Lançamentos</h2>
            </div>

            {releasesLoading && releases.length === 0 ? (
              <div className="flex items-center justify-center gap-2 rounded-xl border border-white/10 bg-white/[0.02] px-4 py-10 text-sm text-[#94A3B8]">
                <Loader2 className="h-4 w-4 animate-spin" strokeWidth={ICON_STROKE} />
                A carregar lançamentos…
              </div>
            ) : releases.length === 0 ? (
              <EmptyState message="Nenhum lançamento publicado ainda. Use Upload no topo." />
            ) : (
              <>
                <div className="space-y-4">
                  {releasesPage.pageItems.map((release) => (
                    <ReleaseCard
                      key={release.id}
                      release={release}
                      onPlayTrack={playReleaseTrack}
                      onEdit={isOwnProfile ? setEditingRelease : undefined}
                      onDelete={handleDeleteRelease}
                      deleting={deletingReleaseId === release.id}
                    />
                  ))}
                </div>
                <Pagination
                  currentPage={releasesPage.safePage}
                  totalItems={releases.length}
                  pageSize={TRACK_PAGE_SIZE}
                  onPageChange={handlePageChange}
                  itemLabel="lançamentos"
                />
              </>
            )}
          </section>
        )}

        {/* ——— Playlists (grade paginada) ——— */}
        {activeTab === 'playlists' && (
          <section>
            <div className="mb-4 flex items-end justify-between gap-3">
              <h2 className="text-xl font-bold text-white">Playlists</h2>
            </div>

            {stats.playlists.length === 0 ? (
              <EmptyState message="Você ainda não criou playlists." />
            ) : (
              <>
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 md:max-lg:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
                  {playlistsPage.pageItems.map((playlist) => (
                    <PlaylistCardLink key={playlist.id} playlist={playlist} />
                  ))}
                </div>
                <Pagination
                  currentPage={playlistsPage.safePage}
                  totalItems={stats.playlists.length}
                  pageSize={GRID_PAGE_SIZE}
                  onPageChange={handlePageChange}
                  itemLabel="playlists"
                />
              </>
            )}
          </section>
        )}

        {/* ——— Curtidas (lista paginada, numeração contínua) ——— */}
        {activeTab === 'liked' && (
          <section>
            <div className="mb-4 flex items-end justify-between gap-3">
              <h2 className="text-xl font-bold text-white">Curtidas</h2>
            </div>

            {stats.likedTracks.length === 0 ? (
              <EmptyState message="Nenhuma música curtida ainda." />
            ) : (
              <>
                <ul className="space-y-1">
                  {likedPage.pageItems.map((track, index) => (
                    <LikedTrackRow
                      key={track.id}
                      track={track}
                      index={likedPage.startIndex + index}
                      onPlay={() =>
                        void playTrack(track, stats.likedTracks)
                      }
                    />
                  ))}
                </ul>
                <Pagination
                  currentPage={likedPage.safePage}
                  totalItems={stats.likedTracks.length}
                  pageSize={TRACK_PAGE_SIZE}
                  onPageChange={handlePageChange}
                  itemLabel="músicas"
                />
              </>
            )}
          </section>
        )}

        {/* ——— Seguindo (grade paginada) ——— */}
        {activeTab === 'following' && (
          <section>
            <div className="mb-4 flex items-end justify-between gap-3">
              <h2 className="text-xl font-bold text-white">Seguindo</h2>
            </div>

            {stats.following.length === 0 ? (
              <EmptyState message="Você ainda não segue nenhum artista." />
            ) : (
              <>
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 md:max-lg:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
                  {followingPage.pageItems.map((artist) => (
                    <FollowingArtistCard
                      key={artist.id}
                      artist={artist}
                      onOpen={() =>
                        navigate(`/artist/${artist.id}`, {
                          state: { artistName: artist.name },
                        })
                      }
                    />
                  ))}
                </div>
                <Pagination
                  currentPage={followingPage.safePage}
                  totalItems={stats.following.length}
                  pageSize={GRID_PAGE_SIZE}
                  onPageChange={handlePageChange}
                  itemLabel="artistas"
                />
              </>
            )}
          </section>
        )}
      </div>

      <EditProfileModal
        open={editOpen}
        profile={profile}
        onClose={closeEdit}
        onSaved={() => {
          closeEdit()
          showToast({
            title: 'Dados alterados com sucesso!',
            subtitle: 'As informações do seu perfil Azuri foram atualizadas.',
            variant: 'success',
          })
        }}
        onSaveError={(message) => {
          showToast({
            title: 'Não foi possível salvar as alterações',
            subtitle: message,
            variant: 'error',
          })
        }}
      />

      <EditReleaseModal
        open={editingRelease != null}
        release={editingRelease}
        artistHandle={profile.handle}
        onClose={() => setEditingRelease(null)}
        onSaved={(updated) => {
          setReleases((prev) =>
            prev.map((item) => (item.id === updated.id ? updated : item)),
          )
        }}
      />
    </div>
  )
}

function StatCard({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-2xl border border-white/10 bg-white/5 px-4 py-4 backdrop-blur-sm">
      <p className="text-2xl font-bold text-white">{value}</p>
      <p className="mt-1 text-xs font-medium uppercase tracking-wide text-[#94A3B8]">
        {label}
      </p>
    </div>
  )
}

function EmptyState({ message }: { message: string }) {
  return (
    <p className="rounded-xl border border-dashed border-white/10 bg-white/[0.02] px-4 py-8 text-center text-sm text-[#94A3B8]">
      {message}
    </p>
  )
}

function ReleaseCard({
  release,
  onPlayTrack,
  onEdit,
  onDelete,
  deleting,
}: {
  release: UserRelease
  onPlayTrack: (release: UserRelease, trackId: string) => void
  onEdit?: (release: UserRelease) => void
  onDelete?: (releaseId: string) => void
  deleting?: boolean
}) {
  return (
    <article className="min-w-0 rounded-2xl border border-white/10 bg-gradient-to-r from-[#111827] via-[#131C2E] to-cyan-950/20 p-3 sm:p-4">
      <div className="flex min-w-0 flex-col gap-4 sm:flex-row">
        <CoverImage
          src={release.coverUrl}
          alt={release.title}
          className="aspect-square w-full max-w-[9rem] shrink-0 rounded-xl shadow-lg sm:h-28 sm:w-28"
          iconClassName="h-10 w-10"
        />
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <span className="shrink-0 rounded-full bg-cyan-400/15 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-cyan-300">
              {release.type}
            </span>
            <span className="shrink-0 text-xs text-[#94A3B8]">{release.releaseDate}</span>
            {(onEdit || onDelete) && (
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {onEdit && (
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => onEdit(release)}
                    title="Editar lançamento"
                    aria-label="Editar lançamento"
                    className="inline-flex shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/5 p-2 text-slate-300 transition max-lg:p-2.5 hover:border-cyan-400/40 hover:bg-cyan-500/15 hover:text-cyan-300 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <Pencil className="h-3.5 w-3.5" strokeWidth={ICON_STROKE} />
                  </button>
                )}
                {onDelete && (
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => onDelete(release.id)}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-red-400/20 bg-red-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-red-300 max-lg:py-2 transition-colors hover:border-red-400/40 hover:bg-red-500/15 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {deleting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={ICON_STROKE} />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5" strokeWidth={ICON_STROKE} />
                    )}
                    Excluir
                  </button>
                )}
              </div>
            )}
          </div>
          <h3 className="truncate text-lg font-bold text-white">
            {release.title}
          </h3>
          <p className="truncate text-sm text-[#94A3B8]">
            {release.artistName}
            {release.genre ? ` · ${release.genre}` : ''}
          </p>

          <ul className="mt-3 space-y-1">
            {release.tracks.map((track) => (
              <li key={track.id}>
                <button
                  type="button"
                  onClick={() => onPlayTrack(release, track.id)}
                  className="group flex w-full items-center gap-3 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-white/5"
                >
                  <span className="w-5 shrink-0 text-center text-xs text-[#94A3B8] group-hover:hidden">
                    {track.trackNumber}
                  </span>
                  <span className="hidden w-5 shrink-0 items-center justify-center text-cyan-400 group-hover:flex">
                    <Play
                      className="h-3.5 w-3.5 translate-x-px"
                      strokeWidth={ICON_STROKE}
                      fill="currentColor"
                    />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-white">
                      {track.title}
                      {track.featArtists ? ` (feat. ${track.featArtists})` : ''}
                    </p>
                  </div>
                  <span className="shrink-0 text-xs tabular-nums text-[#94A3B8]">
                    {track.durationMs > 0
                      ? `${Math.floor(track.durationMs / 60000)}:${String(
                          Math.floor((track.durationMs / 1000) % 60),
                        ).padStart(2, '0')}`
                      : '—'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </article>
  )
}

function PlaylistCardLink({ playlist }: { playlist: UserPlaylist }) {
  return (
    <Link
      to={`/playlist/${playlist.id}`}
      className="group rounded-xl border border-white/5 bg-white/5 p-3 transition-colors hover:border-cyan-400/30 hover:bg-white/10 max-lg:min-w-0"
    >
      <PlaylistCover
        coverUrl={playlist.coverUrl}
        alt={playlist.name}
        className="relative mb-3 aspect-square rounded-lg"
        imgClassName="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
      />
      <h3 className="truncate text-sm font-semibold text-white">
        {playlist.name}
      </h3>
      <p className="mt-1 text-xs text-[#94A3B8]">
        {playlist.tracks.length}{' '}
        {playlist.tracks.length === 1 ? 'faixa' : 'faixas'}
      </p>
    </Link>
  )
}

function LikedTrackRow({
  track,
  index,
  onPlay,
}: {
  track: LikedTrackEntry
  /** Índice global contínuo (0-based) para numeração lateral. */
  index: number
  onPlay: () => void
}) {
  const cover = track.album?.images?.[0]?.url
  const artistLabel = track.artists.map((a) => a.name).join(', ') || 'Artista'

  return (
    <li>
      <button
        type="button"
        onClick={onPlay}
        className="group flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left transition-colors hover:bg-white/5"
      >
        <span className="w-6 shrink-0 text-center text-sm tabular-nums text-[#94A3B8] group-hover:hidden">
          {index + 1}
        </span>
        <span className="hidden w-6 shrink-0 items-center justify-center text-cyan-400 group-hover:flex">
          <Play
            className="h-4 w-4 translate-x-px"
            strokeWidth={ICON_STROKE}
            fill="currentColor"
          />
        </span>
        <CoverImage
          src={cover}
          className="h-10 w-10 shrink-0 rounded-md"
          iconClassName="h-4 w-4"
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-white">{track.name}</p>
          <p className="truncate text-xs text-[#94A3B8]">{artistLabel}</p>
        </div>
      </button>
    </li>
  )
}

function FollowingArtistCard({
  artist,
  onOpen,
}: {
  artist: FollowingArtist
  onOpen: () => void
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex flex-col items-center rounded-2xl border border-white/5 bg-[#111827]/70 p-4 text-center transition-all hover:border-cyan-400/40 hover:bg-[#1E293B]/90"
    >
      {artist.imageUrl ? (
        <img
          src={artist.imageUrl}
          alt={artist.name}
          className="mb-3 aspect-square w-full max-w-24 shrink-0 rounded-full bg-[#0B0F19] object-cover shadow-xl transition-transform group-hover:scale-105"
        />
      ) : (
        <div className="mb-3 flex aspect-square w-full max-w-24 shrink-0 items-center justify-center rounded-full bg-[#0B0F19] shadow-xl">
          <User className="h-8 w-8 text-[#94A3B8]" strokeWidth={ICON_STROKE} />
        </div>
      )}
      <h3 className="w-full truncate text-sm font-bold text-white group-hover:text-cyan-400">
        {artist.name}
      </h3>
      <span className="mt-1 text-[10px] uppercase tracking-wide text-cyan-400/80">
        Artista
      </span>
    </button>
  )
}

const BIO_MAX = 160
const INPUT_FIELD_CLASS =
  'w-full rounded-xl border border-white/10 bg-white/[0.04] py-2.5 pl-10 pr-4 text-sm text-slate-100 placeholder:text-slate-500 transition-all focus:border-cyan-400/60 focus:bg-cyan-950/15 focus:outline-none focus:ring-2 focus:ring-cyan-400/15'

function getProfileInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return `${parts[0][0] ?? ''}${parts[parts.length - 1]?.[0] ?? ''}`.toUpperCase()
}

/** Lowercase, [a-z0-9._], máx. 30 — mantém prefixo @ na UI. */
function formatHandleInput(raw: string): string {
  const cleaned = raw
    .replace(/^@+/, '')
    .replace(/[^a-zA-Z0-9._]/g, '')
    .toLowerCase()
    .slice(0, 30)
  return cleaned ? `@${cleaned}` : ''
}

function generateRandomAvatarUrl(): string {
  const seed = `azuri-${Math.random().toString(36).slice(2, 10)}`
  return `https://picsum.photos/seed/${seed}/256/256`
}

function isDataImage(url: string): boolean {
  return url.trim().startsWith('data:image/')
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('Falha ao carregar imagem'))
    img.src = src
  })
}

/** Recorte central 320×320 + compressão WebP/JPEG para caber no localStorage. */
async function compressAvatarImage(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file)
  try {
    const img = await loadImageElement(objectUrl)
    const size = 320
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas não suportado')

    const minSide = Math.min(
      img.naturalWidth || img.width,
      img.naturalHeight || img.height,
    )
    if (!(minSide > 0)) throw new Error('Imagem inválida')

    const sx = ((img.naturalWidth || img.width) - minSide) / 2
    const sy = ((img.naturalHeight || img.height) - minSide) / 2
    ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size)

    const webp = canvas.toDataURL('image/webp', 0.85)
    if (webp.startsWith('data:image/webp')) return webp
    return canvas.toDataURL('image/jpeg', 0.85)
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

async function dataUrlToFile(dataUrl: string, filename: string): Promise<File> {
  const response = await fetch(dataUrl)
  const blob = await response.blob()
  return new File([blob], filename, {
    type: blob.type || 'image/jpeg',
  })
}

function EditProfileModal({
  open,
  profile,
  onClose,
  onSaved,
  onSaveError,
}: {
  open: boolean
  profile: UserProfile
  onClose: () => void
  onSaved: () => void
  onSaveError: (message: string) => void
}) {
  const titleId = useId()
  const confirmTitleId = useId()
  const { updateProfile, deleteAccount } = useAuth()
  const avatarFileRef = useRef<HTMLInputElement | null>(null)
  const bannerInputRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState(profile.name)
  const [handle, setHandle] = useState(profile.handle)
  const [bio, setBio] = useState(profile.bio)
  const [location, setLocation] = useState(profile.location)
  const [avatarUrl, setAvatarUrl] = useState(profile.avatarUrl)
  const [bannerUrl, setBannerUrl] = useState(profile.bannerUrl)
  const [avatarBroken, setAvatarBroken] = useState(false)
  const [bannerBroken, setBannerBroken] = useState(false)
  const [compressingAvatar, setCompressingAvatar] = useState(false)
  const [avatarDirty, setAvatarDirty] = useState(false)
  const [bannerFile, setBannerFile] = useState<File | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [handleHint, setHandleHint] = useState<
    'idle' | 'checking' | 'available' | 'taken' | 'invalid'
  >('idle')
  const handleCheckTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [noChangesHint, setNoChangesHint] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmText, setConfirmText] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')

  const deletePhrase = getAccountDeleteConfirmPhrase()
  const canConfirmDelete = isAccountDeleteConfirmation(confirmText)

  useEffect(() => {
    if (!open) return
    setName(profile.name)
    setHandle(profile.handle)
    setBio(profile.bio)
    setLocation(profile.location)
    setAvatarUrl(profile.avatarUrl)
    setBannerUrl(resolveProfileBannerUrl(profile.bannerUrl, profile.userId))
    setAvatarBroken(false)
    setBannerBroken(false)
    setCompressingAvatar(false)
    setAvatarDirty(false)
    setBannerFile(null)
    setSaving(false)
    setSaveError('')
    setHandleHint('idle')
    setNoChangesHint(false)
    setConfirmDelete(false)
    setConfirmText('')
    setDeleting(false)
    setDeleteError('')
  }, [open, profile])

  useEffect(() => {
    return () => {
      if (handleCheckTimer.current) clearTimeout(handleCheckTimer.current)
    }
  }, [])

  useEffect(() => {
    setAvatarBroken(false)
  }, [avatarUrl])

  useEffect(() => {
    setBannerBroken(false)
    return () => {
      if (bannerUrl.startsWith('blob:')) URL.revokeObjectURL(bannerUrl)
    }
  }, [bannerUrl])

  useEffect(() => {
    if (!open) return
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      if (saving || deleting) return
      if (confirmDelete) {
        setConfirmDelete(false)
        setConfirmText('')
        setDeleteError('')
        return
      }
      onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose, saving, deleting, confirmDelete])

  const nextHandle = formatHandleInput(handle)
  const resolvedProfileBanner = useMemo(
    () => resolveProfileBannerUrl(profile.bannerUrl, profile.userId),
    [profile.bannerUrl, profile.userId],
  )
  const hasChanges = useMemo(() => {
    const nameChanged = name.trim() !== profile.name.trim()
    const handleChanged = nextHandle !== profile.handle
    const bioChanged = bio.slice(0, BIO_MAX) !== (profile.bio ?? '')
    const locationChanged = location.trim() !== (profile.location ?? '').trim()
    const avatarChanged =
      avatarDirty || avatarUrl.trim() !== (profile.avatarUrl ?? '').trim()
    const bannerChanged =
      bannerFile !== null || bannerUrl.trim() !== resolvedProfileBanner.trim()
    return (
      nameChanged ||
      handleChanged ||
      bioChanged ||
      locationChanged ||
      avatarChanged ||
      bannerChanged
    )
  }, [
    name,
    nextHandle,
    bio,
    location,
    avatarUrl,
    bannerUrl,
    avatarDirty,
    bannerFile,
    resolvedProfileBanner,
    profile,
  ])

  useEffect(() => {
    if (hasChanges) setNoChangesHint(false)
  }, [hasChanges])

  if (!open) return null

  const previewHandle = nextHandle || '@handle'
  const showAvatarImage = Boolean(avatarUrl.trim()) && !avatarBroken
  const showBannerImage = Boolean(bannerUrl.trim()) && !bannerBroken
  const bioLength = bio.length
  const dataAvatar = isDataImage(avatarUrl)
  const busy = compressingAvatar || saving || deleting

  function openAvatarPicker() {
    avatarFileRef.current?.click()
  }

  function exitDeleteConfirm() {
    if (deleting) return
    setConfirmDelete(false)
    setConfirmText('')
    setDeleteError('')
  }

  async function handleDeleteAccount() {
    if (!canConfirmDelete || deleting) return
    setDeleting(true)
    setDeleteError('')
    try {
      await deleteAccount()
      onClose()
      showToast({
        title: 'Sua conta foi excluída permanentemente',
        variant: 'success',
      })
    } catch (error) {
      const friendly = getAppwriteErrorMessage(
        error,
        'Não foi possível excluir a conta. Tente novamente.',
      )
      setDeleteError(friendly)
      showToast({
        title: 'Não foi possível excluir a conta',
        subtitle: friendly,
        variant: 'error',
      })
    } finally {
      setDeleting(false)
    }
  }

  async function handleAvatarFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !file.type.startsWith('image/')) return

    setCompressingAvatar(true)
    try {
      const dataUrl = await compressAvatarImage(file)
      setAvatarUrl(dataUrl)
      setAvatarDirty(true)
      setAvatarBroken(false)
    } catch (error) {
      console.error('Falha ao comprimir avatar:', error)
    } finally {
      setCompressingAvatar(false)
    }
  }

  function handleBannerFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || !file.type.startsWith('image/')) return

    setBannerFile(file)
    setBannerUrl(URL.createObjectURL(file))
    setBannerBroken(false)
  }

  function pickRandomBanner() {
    setBannerFile(null)
    setBannerUrl(getRandomMusicCover(bannerUrl.trim() || undefined))
    setBannerBroken(false)
  }

  function scheduleHandleAvailabilityCheck(raw: string) {
    if (handleCheckTimer.current) clearTimeout(handleCheckTimer.current)
    handleCheckTimer.current = setTimeout(() => {
      void (async () => {
        const username = cleanUsername(raw)
        const formatError = getUsernameFormatError(username)
        if (formatError) {
          setHandleHint('invalid')
          setSaveError(formatError)
          return
        }
        if (username === cleanUsername(profile.handle)) {
          setHandleHint('available')
          setSaveError('')
          return
        }
        setHandleHint('checking')
        try {
          const result = await checkAvailability({
            username,
            excludeUserId: profile.userId,
          })
          if (!result.available.username) {
            setHandleHint('taken')
            setSaveError(
              result.messages.username ||
                'Este nome de usuário já está em uso',
            )
            return
          }
          setHandleHint('available')
          setSaveError('')
        } catch {
          setHandleHint('idle')
        }
      })()
    }, 350)
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (busy) return

    if (!hasChanges) {
      setNoChangesHint(true)
      setSaveError('')
      return
    }

    const cleanedHandle = formatHandleInput(handle)
    const username = cleanUsername(cleanedHandle)
    const formatError = getUsernameFormatError(username)
    if (formatError) {
      setSaveError(formatError)
      setHandleHint('invalid')
      return
    }

    setSaving(true)
    setSaveError('')
    setNoChangesHint(false)
    try {
      if (username !== cleanUsername(profile.handle)) {
        setHandleHint('checking')
        const result = await checkAvailability({
          username,
          excludeUserId: profile.userId,
        })
        if (!result.available.username) {
          const msg =
            result.messages.username ||
            'Este nome de usuário já está em uso'
          setHandleHint('taken')
          setSaveError(msg)
          onSaveError(msg)
          return
        }
        setHandleHint('available')
      }

      const avatarFile =
        avatarDirty && isDataImage(avatarUrl)
          ? await dataUrlToFile(avatarUrl, `avatar-${Date.now()}.webp`)
          : null
      await updateProfile({
        name: name.trim(),
        handle: cleanedHandle,
        bio: bio.slice(0, BIO_MAX),
        location: location.trim().slice(0, 100),
        avatarUrl: avatarDirty ? undefined : avatarUrl.trim(),
        bannerUrl: bannerFile ? undefined : bannerUrl.trim(),
        avatarFile,
        bannerFile,
      })
      onSaved()
    } catch (error) {
      const friendly = getAppwriteErrorMessage(
        error,
        'Não foi possível salvar as alterações. Tente novamente.',
      )
      setSaveError(friendly)
      onSaveError(friendly)
    } finally {
      setSaving(false)
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-md"
      onClick={() => {
        if (deleting) return
        if (confirmDelete) {
          exitDeleteConfirm()
          return
        }
        if (!saving) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={confirmDelete ? confirmTitleId : titleId}
        onClick={(event) => event.stopPropagation()}
        className="relative flex max-h-[min(90dvh,780px)] w-[calc(100vw-2rem)] max-lg:max-h-[min(88dvh,780px)] max-w-lg flex-col overflow-hidden rounded-3xl border border-cyan-400/20 bg-[#0a111a]/95 shadow-[0_24px_70px_rgba(0,0,0,0.75),0_0_40px_rgba(34,211,238,0.08)] backdrop-blur-2xl"
      >
        <input
          ref={avatarFileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="hidden"
          onChange={(event) => void handleAvatarFileChange(event)}
        />
        <input
          ref={bannerInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={handleBannerFileChange}
        />

        {/* Cabeçalho */}
        <div className="flex shrink-0 items-start justify-between gap-3 px-4 pt-5 pb-3 sm:px-6">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-cyan-400/25 bg-cyan-400/10 text-cyan-400">
              <UserCog className="h-5 w-5" strokeWidth={ICON_STROKE} />
            </div>
            <div className="min-w-0">
              <h2
                id={titleId}
                className="text-lg font-bold tracking-tight text-slate-50"
              >
                Editar Perfil
              </h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Personalize como você aparece no Azuri Music
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              if (deleting) return
              if (confirmDelete) {
                exitDeleteConfirm()
                return
              }
              onClose()
            }}
            aria-label="Fechar"
            disabled={deleting}
            className="shrink-0 cursor-pointer rounded-full p-2 text-slate-400 transition-colors hover:bg-white/5 hover:text-white disabled:opacity-50"
          >
            <X className="h-5 w-5" strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto overscroll-contain px-4 pb-4 sm:px-6">
            {/* Mini-banner ao vivo */}
            <div className="pb-1">
              <div className="relative overflow-hidden rounded-2xl border border-white/10">
                {showBannerImage ? (
                  <img
                    src={bannerUrl.trim()}
                    alt=""
                    onError={() => setBannerBroken(true)}
                    className="absolute inset-0 h-full w-full object-cover"
                  />
                ) : (
                  <div className="pointer-events-none absolute inset-0 bg-gradient-to-br from-cyan-950 via-slate-900 to-[#060d15]" />
                )}
                <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#060d15] via-[#060d15]/60 to-transparent" />
                <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-[#0a111a]/90 via-[#0a111a]/55 to-transparent" />

                <div className="absolute top-2.5 right-2.5 z-20 flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={pickRandomBanner}
                    disabled={saving}
                    title="Sortear capa musical"
                    aria-label="Sortear capa musical"
                    className="relative z-20 inline-flex cursor-pointer items-center gap-1 rounded-full border border-white/15 bg-black/40 px-2.5 py-1 text-[10px] font-medium text-slate-100 backdrop-blur-md transition-colors hover:border-cyan-400/40 hover:text-cyan-200 disabled:opacity-60"
                  >
                    <Shuffle className="h-3 w-3 text-cyan-300" strokeWidth={ICON_STROKE} />
                    Sortear
                  </button>
                  <button
                    type="button"
                    onClick={() => bannerInputRef.current?.click()}
                    disabled={saving}
                    className="relative z-20 inline-flex cursor-pointer items-center gap-1 rounded-full border border-white/15 bg-black/40 px-2.5 py-1 text-[10px] font-medium text-slate-100 backdrop-blur-md transition-colors hover:border-cyan-400/40 hover:text-cyan-200 disabled:opacity-60"
                  >
                    <Camera className="h-3 w-3 text-cyan-300" strokeWidth={ICON_STROKE} />
                    Alterar capa
                  </button>
                </div>

                <div className="relative z-10 flex min-w-0 items-center gap-4 p-3.5 pt-11">
                  <button
                    type="button"
                    onClick={openAvatarPicker}
                    disabled={busy}
                    aria-label="Alterar foto de perfil"
                    className="group relative h-16 w-16 shrink-0 cursor-pointer overflow-hidden rounded-full shadow-[0_0_20px_rgba(34,211,238,0.25)] ring-2 ring-cyan-400/50 disabled:cursor-wait"
                  >
                    {showAvatarImage ? (
                      <img
                        src={avatarUrl.trim()}
                        alt=""
                        onError={() => setAvatarBroken(true)}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center bg-cyan-400/15 text-lg font-bold text-cyan-300">
                        {getProfileInitials(getPublicNick({ handle, name }))}
                      </div>
                    )}
                    <span className="absolute inset-0 flex flex-col items-center justify-center gap-0.5 bg-black/60 opacity-0 transition-opacity group-hover:opacity-100">
                      <Camera
                        className="h-4 w-4 text-cyan-300"
                        strokeWidth={ICON_STROKE}
                      />
                      <span className="text-[10px] font-medium text-cyan-100">
                        {compressingAvatar ? '…' : 'Alterar'}
                      </span>
                    </span>
                  </button>
                  <div className="min-w-0">
                    <p className="truncate text-base font-semibold text-slate-50">
                      {previewHandle}
                    </p>
                    {name.trim() && (
                      <p className="truncate text-xs text-slate-400">
                        {name.trim()} · visível só para você
                      </p>
                    )}
                  </div>
                </div>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-3.5">
              <div>
                <IconField
                  label="@Handle"
                  icon={AtSign}
                  value={handle}
                  onChange={(value) => {
                    const next = formatHandleInput(value)
                    setHandle(next)
                    setHandleHint('idle')
                    if (saveError) setSaveError('')
                  }}
                  onBlur={() => {
                    if (!handle.trim()) return
                    scheduleHandleAvailabilityCheck(handle)
                  }}
                  placeholder="@seuhandle"
                />
                {handleHint === 'checking' ? (
                  <p className="mt-1 text-[11px] text-slate-500">Verificando…</p>
                ) : null}
                {handleHint === 'available' && !saveError ? (
                  <p className="mt-1 text-[11px] text-cyan-400">✓ Disponível</p>
                ) : null}
                {handleHint === 'taken' && !saveError ? (
                  <p className="mt-1 text-[11px] text-rose-400" role="alert">
                    ✕ Este nome de usuário já está em uso
                  </p>
                ) : null}
                <p className="mt-1 text-[11px] text-slate-500">
                  Sua identidade pública no Azuri Music.
                </p>
              </div>
              <IconField
                label="Nome pessoal (privado — visível apenas para você)"
                icon={User}
                value={name}
                onChange={setName}
                placeholder="Seu nome"
              />
            </div>

            <label className="block">
              <span className="mb-1.5 flex items-center justify-between gap-2 text-xs font-medium text-slate-400">
                <span>Bio</span>
                <span className="tabular-nums text-slate-500">
                  {bioLength} / {BIO_MAX}
                </span>
              </span>
              <div className="group relative">
                <FileText
                  className="pointer-events-none absolute top-3.5 left-3.5 h-4 w-4 text-slate-400 transition-colors group-focus-within:text-cyan-400"
                  strokeWidth={ICON_STROKE}
                />
                <textarea
                  value={bio}
                  onChange={(event) =>
                    setBio(event.target.value.slice(0, BIO_MAX))
                  }
                  rows={3}
                  maxLength={BIO_MAX}
                  placeholder="Conte um pouco sobre seus gostos musicais"
                  className={`${INPUT_FIELD_CLASS} resize-none`}
                />
              </div>
            </label>

            <IconField
              label="Localização"
              icon={MapPin}
              value={location}
              onChange={setLocation}
              placeholder="São Paulo, Brasil"
            />

            <div className="block">
              <span className="mb-1.5 block text-xs font-medium text-slate-400">
                Avatar
              </span>
              <div className="flex flex-col gap-2">
                {dataAvatar ? (
                  <div className="flex items-center gap-2 rounded-xl border border-cyan-400/20 bg-cyan-400/5 px-3.5 py-2.5">
                    <ImageIcon
                      className="h-4 w-4 shrink-0 text-cyan-400"
                      strokeWidth={ICON_STROKE}
                    />
                    <span className="min-w-0 flex-1 truncate text-sm text-cyan-100/90">
                      Foto carregada do dispositivo
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setAvatarUrl('')
                        setAvatarDirty(false)
                      }}
                      aria-label="Remover foto local"
                      title="Limpar e usar URL"
                      className="cursor-pointer rounded-lg p-1 text-slate-400 transition-colors hover:bg-white/5 hover:text-white"
                    >
                      <X className="h-3.5 w-3.5" strokeWidth={ICON_STROKE} />
                    </button>
                  </div>
                ) : (
                  <div className="group relative">
                    <ImageIcon
                      className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-slate-400 transition-colors group-focus-within:text-cyan-400"
                      strokeWidth={ICON_STROKE}
                    />
                    <input
                      type="url"
                      value={avatarUrl}
                      onChange={(event) => {
                        setAvatarUrl(event.target.value)
                        setAvatarDirty(false)
                      }}
                      placeholder="https://..."
                      className={INPUT_FIELD_CLASS}
                    />
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={openAvatarPicker}
                    disabled={busy}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-cyan-400/25 bg-cyan-400/10 px-3 py-2.5 text-xs font-medium text-cyan-300 transition-colors hover:border-cyan-400/50 hover:bg-cyan-400/20 hover:text-cyan-200 disabled:cursor-wait disabled:opacity-60"
                  >
                    <Upload className="h-3.5 w-3.5" strokeWidth={ICON_STROKE} />
                    {compressingAvatar ? 'Processando…' : 'Enviar foto'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAvatarUrl(generateRandomAvatarUrl())
                      setAvatarDirty(false)
                    }}
                    disabled={busy}
                    title="Gerar avatar"
                    aria-label="Gerar avatar aleatório"
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-cyan-400/25 bg-cyan-400/10 px-3 py-2.5 text-xs font-medium text-cyan-300 transition-colors hover:border-cyan-400/50 hover:bg-cyan-400/20 hover:text-cyan-200 disabled:opacity-60"
                  >
                    <Shuffle className="h-3.5 w-3.5" strokeWidth={ICON_STROKE} />
                    Gerar
                  </button>
                </div>
              </div>
            </div>

            <div className="block">
              <span className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-400">
                <ImagePlus
                  className="h-3.5 w-3.5 text-cyan-400/80"
                  strokeWidth={ICON_STROKE}
                />
                Foto de Capa
              </span>
              <div className="flex flex-col gap-2">
                {bannerFile ? (
                  <div className="flex items-center gap-2 rounded-xl border border-cyan-400/20 bg-cyan-400/5 px-3.5 py-2.5">
                    <ImagePlus
                      className="h-4 w-4 shrink-0 text-cyan-400"
                      strokeWidth={ICON_STROKE}
                    />
                    <span className="min-w-0 flex-1 truncate text-sm text-cyan-100/90">
                      Capa carregada do dispositivo
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setBannerFile(null)
                        setBannerUrl('')
                      }}
                      aria-label="Remover capa local"
                      title="Limpar e usar URL"
                      className="cursor-pointer rounded-lg p-1 text-slate-400 transition-colors hover:bg-white/5 hover:text-white"
                    >
                      <X className="h-3.5 w-3.5" strokeWidth={ICON_STROKE} />
                    </button>
                  </div>
                ) : (
                  <div className="group relative">
                    <ImagePlus
                      className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-slate-400 transition-colors group-focus-within:text-cyan-400"
                      strokeWidth={ICON_STROKE}
                    />
                    <input
                      type="url"
                      value={bannerUrl}
                      onChange={(event) => {
                        setBannerUrl(event.target.value)
                      }}
                      placeholder="https://..."
                      className={INPUT_FIELD_CLASS}
                    />
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => bannerInputRef.current?.click()}
                    disabled={saving}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-cyan-400/25 bg-cyan-400/10 px-3 py-2.5 text-xs font-medium text-cyan-300 transition-colors hover:border-cyan-400/50 hover:bg-cyan-400/20 hover:text-cyan-200 disabled:cursor-wait disabled:opacity-60"
                  >
                    <Upload className="h-3.5 w-3.5" strokeWidth={ICON_STROKE} />
                    Enviar capa
                  </button>
                  <button
                    type="button"
                    onClick={pickRandomBanner}
                    disabled={saving}
                    title="Sortear capa musical"
                    aria-label="Sortear capa musical"
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2.5 text-xs font-medium text-slate-300 transition-colors hover:border-cyan-400/35 hover:bg-cyan-400/10 hover:text-cyan-200 disabled:opacity-60"
                  >
                    <Shuffle className="h-3.5 w-3.5" strokeWidth={ICON_STROKE} />
                    Sortear capa musical
                  </button>
                </div>
              </div>
            </div>

            {noChangesHint ? (
              <p className="text-xs text-slate-500">Nenhuma alteração foi feita.</p>
            ) : null}
            {saveError ? (
              <p className="text-xs text-rose-400">{saveError}</p>
            ) : null}

            <div className="border-t border-white/10 pt-4 mt-4">
              <div className="rounded-xl border border-red-500/25 bg-red-500/[0.04] p-4">
                <p className="text-xs leading-relaxed text-slate-400">
                  A exclusão remove permanentemente seu perfil, curtidas, artistas
                  seguidos e histórico. Esta ação não pode ser desfeita.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmDelete(true)
                    setConfirmText('')
                    setDeleteError('')
                  }}
                  disabled={busy}
                  className="mt-3 bg-red-500/15 hover:bg-red-500/25 text-red-400 border border-red-500/40 font-medium px-4 py-2 rounded-lg transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Excluir minha conta
                </button>
              </div>
            </div>
          </div>

          {/* Rodapé */}
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-white/10 bg-white/[0.02] px-4 py-3 sm:gap-3 sm:px-6 sm:py-4">
            <button
              type="button"
              onClick={onClose}
              disabled={saving || deleting}
              className="cursor-pointer rounded-xl px-4 py-2 text-sm font-medium text-slate-300 transition-colors hover:bg-white/5 hover:text-white disabled:opacity-50"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={busy || !hasChanges}
              className="flex shrink-0 cursor-pointer items-center gap-2 rounded-xl bg-cyan-400 px-4 py-2.5 text-sm font-semibold text-slate-950 sm:px-5 shadow-[0_0_20px_rgba(34,211,238,0.35)] transition-all hover:bg-cyan-300 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saving ? (
                <Loader2 className="h-4 w-4 animate-spin" strokeWidth={ICON_STROKE} />
              ) : (
                <Check className="h-4 w-4" strokeWidth={ICON_STROKE} />
              )}
              {saving ? 'Salvando alterações...' : 'Salvar Alterações'}
            </button>
          </div>
        </form>

        {confirmDelete ? (
          <div className="absolute inset-0 z-20 flex flex-col bg-[#0a111a]/98 backdrop-blur-xl">
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-y-auto px-6 py-8">
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-red-500/40 bg-red-500/15 text-red-400">
                <AlertTriangle className="h-7 w-7" strokeWidth={ICON_STROKE} />
              </div>
              <div className="max-w-sm text-center">
                <h3
                  id={confirmTitleId}
                  className="text-lg font-bold tracking-tight text-slate-50"
                >
                  Excluir conta definitivamente
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">
                  Esta ação é irreversível. Todos os seus dados no Azuri Music
                  serão apagados permanentemente.
                </p>
              </div>

              <label className="w-full max-w-sm text-left">
                <span className="mb-2 block text-xs leading-relaxed text-slate-400">
                  Para confirmar permanentemente, digite "
                  <span className="font-bold text-red-400">
                    {deletePhrase}
                  </span>
                  " no campo abaixo:
                </span>
                <input
                  type="text"
                  value={confirmText}
                  onChange={(event) => setConfirmText(event.target.value)}
                  placeholder={deletePhrase}
                  disabled={deleting}
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  className="w-full rounded-xl border border-red-500/40 bg-black/40 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-600 outline-none transition focus:border-red-500 disabled:opacity-60"
                />
              </label>

              {deleteError ? (
                <p className="max-w-sm text-center text-xs text-rose-400">
                  {deleteError}
                </p>
              ) : null}

              <div className="flex w-full max-w-sm flex-col gap-2 sm:flex-row sm:justify-end">
                <button
                  type="button"
                  onClick={exitDeleteConfirm}
                  disabled={deleting}
                  className="cursor-pointer rounded-xl px-4 py-2.5 text-sm font-medium text-slate-300 transition-colors hover:bg-white/5 hover:text-white disabled:opacity-50"
                >
                  Voltar
                </button>
                <button
                  type="button"
                  onClick={() => void handleDeleteAccount()}
                  disabled={!canConfirmDelete || deleting}
                  className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl bg-red-600 px-4 py-2.5 text-sm font-semibold text-white shadow-[0_0_20px_rgba(239,68,68,0.35)] transition hover:bg-red-500 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {deleting ? (
                    <Loader2
                      className="h-4 w-4 animate-spin"
                      strokeWidth={ICON_STROKE}
                    />
                  ) : null}
                  {deleting
                    ? 'Apagando conta…'
                    : 'Apagar conta definitivamente'}
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  )
}

function IconField({
  label,
  icon: Icon,
  value,
  onChange,
  onBlur,
  placeholder,
}: {
  label: string
  icon: LucideIcon
  value: string
  onChange: (value: string) => void
  onBlur?: () => void
  placeholder?: string
}) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-medium text-slate-400">
        {label}
      </span>
      <div className="group relative">
        <Icon
          className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-slate-400 transition-colors group-focus-within:text-cyan-400"
          strokeWidth={ICON_STROKE}
        />
        <input
          type="text"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onBlur={onBlur}
          placeholder={placeholder}
          spellCheck={false}
          className={INPUT_FIELD_CLASS}
        />
      </div>
    </label>
  )
}
