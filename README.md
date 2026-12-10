<p align="center">
  <img src="public/logo.png" alt="Azuri Music" width="120" />
</p>

<h1 align="center">Azuri Music</h1>

<p align="center">
  <strong>Streaming musical em alta definição</strong> com estética <strong>glassmorphism ciano neon</strong>, equalizador em tempo real, letras sincronizadas ao vivo, recomendações personalizadas e um espaço dedicado para <strong>artistas independentes</strong>.
</p>

<p align="center">
  <a href="#-visão-geral-e-arquitetura">Arquitetura</a> •
  <a href="#-módulos-e-funcionalidades">Funcionalidades</a> •
  <a href="#-estrutura-de-pastas">Estrutura</a> •
  <a href="#-instalação-e-execução">Instalação</a> •
  <a href="#-variáveis-de-ambiente">Variáveis de Ambiente</a> •
  <a href="#-deploy">Deploy</a> •
  <a href="#-segurança--privacidade">Segurança</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/React_19-61DAFB?style=for-the-badge&logo=react&logoColor=000" alt="React" />
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=fff" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Vite-646CFF?style=for-the-badge&logo=vite&logoColor=fff" alt="Vite" />
  <img src="https://img.shields.io/badge/Tailwind_CSS_4-06B6D4?style=for-the-badge&logo=tailwindcss&logoColor=fff" alt="Tailwind CSS" />
  <img src="https://img.shields.io/badge/Zustand-443E38?style=for-the-badge&logo=react&logoColor=fff" alt="Zustand" />
  <img src="https://img.shields.io/badge/React_Router-CA4245?style=for-the-badge&logo=reactrouter&logoColor=fff" alt="React Router" />
  <img src="https://img.shields.io/badge/Lucide_Icons-F56565?style=for-the-badge&logo=lucide&logoColor=fff" alt="Lucide Icons" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js_18+-339933?style=for-the-badge&logo=nodedotjs&logoColor=fff" alt="Node.js" />
  <img src="https://img.shields.io/badge/Express_5-000000?style=for-the-badge&logo=express&logoColor=fff" alt="Express" />
  <img src="https://img.shields.io/badge/FFmpeg-007808?style=for-the-badge&logo=ffmpeg&logoColor=fff" alt="FFmpeg" />
  <img src="https://img.shields.io/badge/yt--dlp-FF0000?style=for-the-badge&logo=youtube&logoColor=fff" alt="yt-dlp" />
  <img src="https://img.shields.io/badge/Appwrite-FD366E?style=for-the-badge&logo=appwrite&logoColor=fff" alt="Appwrite" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Web_Audio_API-FF5722?style=for-the-badge&logo=mdnwebdocs&logoColor=fff" alt="Web Audio API" />
  <img src="https://img.shields.io/badge/Spotify_Web_API-1DB954?style=for-the-badge&logo=spotify&logoColor=fff" alt="Spotify Web API" />
  <img src="https://img.shields.io/badge/Google_Gemini-4285F4?style=for-the-badge&logo=googlegemini&logoColor=fff" alt="Google Gemini" />
  <img src="https://img.shields.io/badge/LRCLIB-94A3B8?style=for-the-badge" alt="LRCLIB" />
  <img src="https://img.shields.io/badge/Genius-FFFF64?style=for-the-badge&logo=genius&logoColor=000" alt="Genius" />
  <img src="https://img.shields.io/badge/Oxlint-00E5FF?style=for-the-badge&logoColor=000" alt="Oxlint" />
</p>

---

## 🧭 Visão Geral e Arquitetura

O Azuri Music é organizado em **três camadas**: o navegador nunca fala diretamente com fontes de áudio nem guarda segredos, e todo o dado do usuário fica no Appwrite com permissões por linha.

```text
┌────────────────────────────┐   HTTP (CORS + rate limit)   ┌──────────────────────────────┐
│  Frontend SPA (src/)       │ ───────────────────────────▶ │  Backend :3001 (server/)     │
│  React · Vite · Tailwind   │   /api/stream · /api/lyrics  │  Express · yt-dlp · FFmpeg   │
│  Zustand · Web Audio API   │   /api/spotify/token · ...   │  Proxy de stream e de tokens │
└─────────────┬──────────────┘                              └──────────────┬───────────────┘
              │ Appwrite Web SDK                                           │ node-appwrite
              ▼                                                            ▼
        ┌──────────────────────────────────────────────────────────────────────┐
        │  Appwrite (BaaS) — banco azuri_db + Storage + Auth + Functions       │
        └──────────────────────────────────────────────────────────────────────┘
```

### 1. Frontend — React + Vite + Tailwind CSS (`src/`)

- SPA com **React 19**, rotas via **React Router 7** e estado global do player em **Zustand** (`src/store/usePlayerStore.ts`).
- Layout responsivo para **Desktop, Tablet e Mobile (320px–440px)**: sidebar lateral no desktop, oculta no mobile, com player compacto e card expansível.
- **Motor de áudio com Web Audio API** (`src/services/audioEngine.ts`): `AudioContext` com equalizador de 5 bandas `BiquadFilterNode` (60 Hz, 230 Hz, 910 Hz, 3.6 kHz e 14 kHz), normalização via `DynamicsCompressorNode`, crossfade e `AnalyserNode` alimentando o visualizador de espectro e batida.
- Design System Azuri: fundo `#0B0F19`, superfícies `#111827`, destaque neon `#00E5FF`, texto `#F8FAFC` / `#94A3B8`.

### 2. Backend — Proxy de Streaming e de Tokens (`server/`, porta `:3001`)

Servidor **Node.js + Express 5** (`server/src/index.ts` + `server/src/security.ts`):

- **Resolução progressiva de áudio**: busca multi-fonte (play-dl, youtubei.js e fallback `yt-dlp` com `ytsearch`/`scsearch`), descarte de prévias e faixas com DRM, e entrega via URL HTTP progressiva ou pipe `yt-dlp | FFmpeg → MP3` com suporte a `Range` (seek) e cache em `server/cache/`.
- **Qualidade sob demanda**: `quality=low | medium | high | ultra` mapeada para o bitrate escolhido em Configurações.
- **Proxy seguro do Spotify**: `GET /api/spotify/token` usa *Client Credentials* no servidor. O `SPOTIFY_CLIENT_SECRET` **nunca** vai para o bundle.
- **Letras**: busca e normalização multi-fonte (LRCLIB, Genius e outras) com filtros anti-spam, além de sincronização assistida por IA (Google Gemini) em `aiLyricsSync.ts`.
- **Segurança**: allowlist de origens (`ALLOWED_ORIGINS` + `originGuard`), cabeçalhos de segurança, **rate limiting por IP** em `/api/stream` e `/api/spotify`, validação de URLs de mídia confiáveis e suporte a `TRUST_PROXY`.

Principais rotas:

| Método | Rota | Função |
|--------|------|--------|
| GET | `/api/stream`, `/api/stream/resolve` | Resolve e transmite o áudio da faixa |
| GET | `/api/video`, `/api/video/stream` | Vídeo progressivo (≤ 720p) para o modo palco/PiP |
| GET | `/api/search` | Busca de faixas no catálogo externo |
| GET | `/api/spotify/token` | Token do Spotify gerado no servidor |
| GET | `/api/artist-meta`, `/api/artist/avatar`, `/api/artist-tracks` | Metadados, avatar e faixas de artistas |
| GET | `/api/lyrics`, `/api/lyrics/search`, `/api/lyrics/candidate` | Letras sincronizadas e completas |
| POST | `/api/lyrics/ai-sync` | Alinhamento de letras com IA |
| POST | `/api/pulse/insights` | Insights do "Meu Pulso" (Gemini) |
| POST | `/api/auth/check-availability` | Disponibilidade de e-mail e @nick no cadastro |
| POST | `/api/account/delete` | Exclusão permanente de conta (Appwrite Server SDK) |

### 3. BaaS — Appwrite (`azuri_db`)

- **Auth**: cadastro e login com sessão restaurada no boot (`src/contexts/AuthContext.tsx`).
- **Tabelas** (TablesDB): `profiles`, `user_settings` (qualidade, EQ e preferências), `liked_tracks`, `followed_artists`, `listening_history`, `user_last_played`, `track_reactions`, `pulse_readings`, `releases` e `release_tracks` (catálogo do Azuri Studio).
- **Storage**: bucket de mídia único (capas, áudios e avatares organizados por prefixo).
- **Function** `functions/enforce-min-age`: bloqueia cadastros com idade inferior a 13 anos.
- **Privacidade**: cada linha recebe permissões de leitura, escrita e exclusão só para o dono (`ownerPermissions`). Apenas lançamentos **públicos** ganham `read("any")`, e a identidade exibida publicamente é sempre o **@nick**.

> As **playlists** do usuário são persistidas localmente (`localStorage`, isoladas pelo ID do usuário) em `src/services/libraryStorage.ts`.

---

## ✨ Módulos e Funcionalidades

### 🌐 Modo Visitante (acesso público, sem conta)

| Rota | Descrição |
|------|-----------|
| `/` · `/welcome` | **Landing Page** interativa com preview Desktop vs. Mobile, vitrines de recursos e comparação de planos. Usuário logado é redirecionado para `/home`. |
| `/explore` | **Explorar**: busca no catálogo global + lançamentos do Azuri Studio, com **prévias reais de 30 segundos** (`GUEST_PREVIEW_LIMIT_SEC`) e modal de conversão para cadastro. |
| `/lyrics` | **Letras ao Vivo**: pesquisa aberta de letras sincronizadas e completas, com palco de leitura dedicado. |

### 🔐 Experiência Autenticada

| Rota | Descrição |
|------|-----------|
| `/home` | Motor de **recomendação dinâmica**: prateleiras por gênero favorito, afinidade com artistas, histórico recente (penaliza faixas repetidas) e lançamentos do Studio. Cache curto e proteção contra `429` do Spotify. |
| `/search` | Busca completa de faixas, artistas e lançamentos. |
| `/library` | **Biblioteca & Playlists**: músicas curtidas, artistas seguidos e playlists com capas temáticas. |
| `/playlist/:id` · `/artist/:id` · `/album/:id` | Páginas de playlist, artista e álbum/lançamento. |
| `/profile` | **Perfil público por @nick**: avatar, lançamentos publicados e edição de perfil (nome civil e e-mail nunca aparecem). |
| `/pulse` | **Meu Pulso**: estatísticas de escuta (minutos, top artistas, gêneros e faixas) com insights gerados por IA. |
| `/settings` | **Configurações**: equalizador de 5 bandas em tempo real com presets (Flat, Bass Boost, Underground/Phonk, Vocal, Eletrônica e Personalizado), qualidade de áudio (96 kbps, 160 kbps, 320 kbps e Hi-Fi), crossfade e autoplay de similares. |

### 🎙️ Azuri Studio (`/studio/upload`)

Área para **artistas independentes** publicarem, editarem e gerenciarem **Singles, EPs e Álbuns**: capa, faixas com áudio, letras por faixa e visibilidade (público ou privado). Os lançamentos ficam em `releases` / `release_tracks`, e a mídia no Storage do Appwrite. O atalho `/upload` redireciona para esta rota.

### 🎧 Player & Letras Sincronizadas

- Reprodução **contínua e sem limite após o login**, fila inteligente e retomada da última faixa e do progresso (`user_last_played`).
- Card expansível com **visualizador de batida e waveform** (Desktop e Mobile), reações emoji na waveform e modo vídeo (palco, split com letras e PiP flutuante).
- **Letras sincronizadas** via **LRCLIB** (com fallback multi-fonte), renderização a 60 fps, **ajuste fino de tempo (offset)**, Tap Sync e sincronização assistida por IA.

---

## 📁 Estrutura de Pastas

```text
Azuri Music/
├── public/                         # Assets estáticos (logo.png, favicon.svg, icons.svg)
├── src/                            # Frontend SPA
│   ├── App.tsx                     # Rotas públicas/privadas, boot e overlays globais
│   ├── main.tsx                    # Entry point
│   ├── index.css                   # Tema Azuri + Tailwind
│   ├── pages/                      # Landing, Explore, LiveLyrics, Home, Search, Library,
│   │                               # Playlist, Artist, Album, Profile, Pulse, Settings,
│   │                               # StudioUpload, VideoEmbed
│   ├── components/
│   │   ├── layout/                 # AppLayout, Sidebar, RightSidebar, MainContent, MusicPlayer
│   │   ├── landing/                # Header, Footer, FeatureShowcases, InteractivePreview
│   │   ├── explore/                # Cards, GuestPreviewPlayer, GuestConversionModal, ...
│   │   ├── liveLyrics/             # LyricsStage, LyricsResultRow
│   │   └── *.tsx                   # LyricsView, TrackRow, TrackWaveform, AuthModal,
│   │                               # EditReleaseModal, ShareModal, VideoStageView, ...
│   ├── contexts/                   # AuthContext, PlayerContext
│   ├── hooks/                      # useGuestPreview, useExploreSearch, useLiveLyrics, ...
│   ├── services/                   # audioEngine, spotify, lyricsService, recommendationService,
│   │                               # releasesService, likedTracksService, userSettingsService,
│   │                               # libraryStorage, listeningHistory, pulseService, ...
│   ├── store/                      # usePlayerStore, useToastStore (Zustand)
│   ├── lib/                        # appwrite.ts (SDK + permissões), apiConfig.ts
│   ├── utils/                      # userIdentity (@nick), waveformGenerator, mediaUrl, ...
│   ├── constants/                  # Capas padrão
│   └── types/                      # Tipos auxiliares (Document PiP)
├── server/                         # Backend Express (:3001)
│   ├── src/
│   │   ├── index.ts                # Rotas, proxy de stream/vídeo, letras, token Spotify
│   │   ├── security.ts             # CORS, originGuard, headers e rate limiting
│   │   ├── aiLyricsSync.ts         # Sincronização de letras com Gemini
│   │   ├── pulseInsights.ts        # Insights do Meu Pulso com Gemini
│   │   └── utils/lyricsNormalizer.ts
│   ├── cache/                      # Cache em disco (só o .gitkeep é versionado)
│   ├── .env.example
│   └── package.json
├── functions/
│   └── enforce-min-age/            # Appwrite Function (idade mínima de 13 anos)
├── .env.example                    # Variáveis públicas do frontend (VITE_*)
├── index.html
├── vite.config.ts
└── package.json
```

---

## 🚀 Instalação e Execução

### Pré-requisitos

- **Node.js 18+** e npm
- **Python 3** com **yt-dlp** instalado: `pip install -U yt-dlp` (o servidor executa `python -m yt_dlp`)
- **FFmpeg**: já incluído via `ffmpeg-static`; se não estiver disponível, o servidor usa o `ffmpeg` do `PATH`
- Conta e projeto no **[Appwrite](https://appwrite.io)** com o banco `azuri_db`, as tabelas e o bucket listados acima
- App no **[Spotify Developer Dashboard](https://developer.spotify.com/dashboard)** (Client ID e Client Secret)
- Opcional: chave do **[Google AI Studio](https://aistudio.google.com/apikey)** (Gemini) e token da **[Genius API](https://genius.com/api-clients)**

### 1. Clonar o repositório

```bash
git clone <url-do-repositorio>
cd "Azuri Music"
```

### 2. Instalar dependências

```bash
npm install                # frontend (raiz)
npm --prefix server install  # backend
```

### 3. Configurar o ambiente

```bash
cp .env.example .env
cp server/.env.example server/.env
```

Preencha os valores conforme a seção [Variáveis de Ambiente](#-variáveis-de-ambiente).

### 4. Executar em desenvolvimento

```bash
# Backend em http://localhost:3001
npm --prefix server run dev

# Frontend em http://localhost:5173 (em outro terminal)
npm run dev

# Ou os dois juntos
npm run dev:all
```

### 5. Build de produção

```bash
npm run build                 # tsc -b + vite build → dist/
npm run preview               # pré-visualiza o build

npm --prefix server run build # tsc → server/dist/
npm --prefix server start     # node dist/index.js
```

### Scripts disponíveis

| Local | Comando | Descrição |
|-------|---------|-----------|
| Raiz | `npm run dev` | Servidor Vite (porta 5173) |
| Raiz | `npm run dev:all` | Frontend + backend juntos (`concurrently`) |
| Raiz | `npm run build` | Type-check + build de produção |
| Raiz | `npm run preview` | Preview do build |
| Raiz | `npm run lint` | Oxlint |
| Server | `npm run dev` | Express com `tsx --watch` na porta 3001 |
| Server | `npm run build` | Compila para `server/dist/` |
| Server | `npm start` | Sobe o build de produção |

---

## 🔑 Variáveis de Ambiente

> Use apenas placeholders. **Nunca** commite os arquivos `.env` reais.

### Frontend — `.env` (raiz)

Tudo com prefixo `VITE_` entra no bundle **público**. Coloque aqui apenas IDs públicos, nunca segredos.

```env
VITE_STREAM_API_URL=http://localhost:3001

VITE_APPWRITE_ENDPOINT=https://cloud.appwrite.io/v1
VITE_APPWRITE_PROJECT_ID=seu_project_id
VITE_APPWRITE_DATABASE_ID=azuri_db
VITE_APPWRITE_PROFILES_TABLE_ID=seu_profiles_table_id
VITE_APPWRITE_AVATARS_BUCKET_ID=seu_avatars_bucket_id
VITE_APPWRITE_MEDIA_BUCKET_ID=seu_media_bucket_id
VITE_APPWRITE_LISTENING_HISTORY_TABLE_ID=seu_listening_history_table_id
VITE_APPWRITE_LIKED_TRACKS_TABLE_ID=seu_liked_tracks_table_id
VITE_APPWRITE_FOLLOWED_ARTISTS_TABLE_ID=seu_followed_artists_table_id
VITE_APPWRITE_USER_LAST_PLAYED_TABLE_ID=seu_user_last_played_table_id
VITE_APPWRITE_TRACK_REACTIONS_TABLE_ID=seu_track_reactions_table_id
VITE_APPWRITE_USER_SETTINGS_TABLE_ID=seu_user_settings_table_id
VITE_APPWRITE_PULSE_READINGS_TABLE_ID=seu_pulse_readings_table_id
VITE_APPWRITE_RELEASES_TABLE_ID=seu_releases_table_id
VITE_APPWRITE_RELEASE_TRACKS_TABLE_ID=seu_release_tracks_table_id
```

### Backend — `server/.env`

```env
PORT=3001

# Spotify (somente no servidor)
SPOTIFY_CLIENT_ID=seu_spotify_client_id
SPOTIFY_CLIENT_SECRET=seu_spotify_client_secret

# IA e letras (opcionais)
GEMINI_API_KEY=sua_gemini_api_key
GENIUS_ACCESS_TOKEN=seu_genius_token

# Appwrite Server SDK (exclusão de conta) — nunca use prefixo VITE_
APPWRITE_ENDPOINT=https://cloud.appwrite.io/v1
APPWRITE_PROJECT_ID=seu_project_id
APPWRITE_API_KEY=sua_api_key_de_servidor
APPWRITE_DATABASE_ID=azuri_db
APPWRITE_AVATARS_BUCKET_ID=seu_avatars_bucket_id
APPWRITE_LISTENING_HISTORY_TABLE_ID=seu_listening_history_table_id
APPWRITE_PULSE_READINGS_TABLE_ID=seu_pulse_readings_table_id

# Segurança / deploy
ALLOWED_ORIGINS=http://localhost:5173,http://127.0.0.1:5173
# NODE_ENV=production
# TRUST_PROXY=1
# RATE_LIMIT_STREAM_PER_MIN=30
# RATE_LIMIT_SPOTIFY_PER_MIN=60

# yt-dlp: cookies opcionais contra bloqueio "not a bot" (use apenas um)
# YTDLP_COOKIES_FROM_BROWSER=chrome
# YTDLP_COOKIES_FILE=/caminho/para/cookies.txt
```

---

## 🌍 Deploy

1. **Backend** (Render, Railway, Fly.io, VPS…): instale Python 3 + `yt-dlp` no host, rode `npm --prefix server install && npm --prefix server run build` e inicie com `npm --prefix server start`. Defina `NODE_ENV=production`, `ALLOWED_ORIGINS` com o domínio do frontend e `TRUST_PROXY=1` se houver proxy reverso.
2. **Frontend** (Vercel, Netlify, Appwrite Sites…): defina as variáveis `VITE_*`, com `VITE_STREAM_API_URL` apontando para a URL pública do backend, e publique `dist/` gerado por `npm run build`. Configure o fallback de SPA (todas as rotas → `index.html`).
3. **Appwrite**: adicione o domínio do frontend como plataforma Web do projeto e faça o deploy da Function `functions/enforce-min-age` (veja o [README da função](functions/enforce-min-age/README.md)).

---

## 🛡️ Segurança & Privacidade

- **Tokens protegidos no servidor**: `SPOTIFY_CLIENT_SECRET`, `GEMINI_API_KEY`, `GENIUS_ACCESS_TOKEN` e `APPWRITE_API_KEY` existem apenas em `server/.env`. O frontend recebe só tokens de curta duração via `/api/spotify/token`.
- **Origem e abuso**: CORS com allowlist, bloqueio `403` para origens não autorizadas em produção, rate limiting por IP e validação de URLs de mídia antes de qualquer `yt-dlp` ou `FFmpeg`.
- **Permissões por usuário no Appwrite**: cada linha é lida, editada e excluída apenas pelo dono. Só lançamentos marcados como públicos recebem leitura aberta.
- **Identidade pública via @nick**: nome civil e e-mail nunca aparecem em telas públicas (`src/utils/userIdentity.ts`). Sem nick, é exibido um fallback genérico.
- **Idade mínima** de 13 anos validada no cliente e reforçada pela Appwrite Function.
- **Git**: `.env*`, caches (`server/cache/`), artefatos do yt-dlp (`*.part`, `*--Frag*`, cookies), builds e `node_modules/` estão no `.gitignore`. Apenas os `.env.example` são versionados.

---

<p align="center">
  Suas músicas favoritas em alta fidelidade e espaço aberto para artistas independentes — <strong>Azuri Music</strong>
</p>
