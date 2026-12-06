import React from 'react';
import { ArrowLeft, ExternalLink, FileText, Globe, Layers, ShieldCheck } from 'lucide-react';

interface LegalViewProps {
  page: 'privacy' | 'terms';
  onNavigate: (page: 'privacy' | 'terms') => void;
  onBack: () => void;
}

export const LegalView: React.FC<LegalViewProps> = ({ page, onNavigate, onBack }) => {
  const isPrivacy = page === 'privacy';

  return (
    <div className="space-y-8 max-w-4xl min-w-0 w-full pb-12">
      {/* Top Header & Navigation */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="min-w-[44px] min-h-[44px] rounded-full border border-neutral-800 flex items-center justify-center text-white hover:bg-neutral-900 transition-colors shrink-0"
            aria-label="Go back"
          >
            <ArrowLeft className="w-5 h-5" strokeWidth={1.75} />
          </button>
          <div>
            <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-white">
              {isPrivacy ? 'Privacy Policy' : 'Terms of Service'}
            </h1>
            <p className="text-xs text-neutral-500 mt-0.5">
              Alive Internet Theory (AIT) · Stream Aggregator & Indexer
            </p>
          </div>
        </div>

        {/* Tab Switcher */}
        <div className="flex items-center gap-1.5 p-1 rounded-full border border-neutral-800 bg-neutral-950">
          <button
            type="button"
            onClick={() => onNavigate('terms')}
            className={`px-4 py-1.5 rounded-full text-xs font-medium transition-colors ${
              !isPrivacy
                ? 'bg-white text-black'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            Terms of Service
          </button>
          <button
            type="button"
            onClick={() => onNavigate('privacy')}
            className={`px-4 py-1.5 rounded-full text-xs font-medium transition-colors ${
              isPrivacy
                ? 'bg-white text-black'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            Privacy Policy
          </button>
        </div>
      </div>

      {/* Primary Stream Aggregator Disclosure Box */}
      <div className="border border-neutral-800 bg-neutral-950/70 rounded-2xl p-6 space-y-4">
        <div className="flex items-center gap-2.5 text-white">
          <Layers className="w-5 h-5 text-neutral-300" strokeWidth={1.75} />
          <h2 className="text-base font-semibold tracking-tight">
            Stream Aggregator & Media Indexing Notice
          </h2>
        </div>

        <p className="text-sm text-neutral-300 leading-relaxed">
          <strong className="text-white">Alive Internet Theory (AIT)</strong> operates exclusively as a unified digital media aggregator, search catalog, and streaming indexer. AIT provides a streamlined interface to discover, organize, and view media hosted across external third-party content providers, public direct links, external embeds, and personal media servers (such as user-connected Jellyfin instances).
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
          <div className="border border-neutral-800/80 rounded-xl p-3.5 space-y-1 bg-black/40">
            <div className="text-xs font-medium text-white flex items-center gap-1.5">
              <Globe className="w-3.5 h-3.5 text-neutral-400" />
              <span>No Content Hosting</span>
            </div>
            <p className="text-xs text-neutral-400 leading-normal">
              AIT does not store, upload, mirror, host, or broadcast video files, audio tracks, or documents on its servers.
            </p>
          </div>

          <div className="border border-neutral-800/80 rounded-xl p-3.5 space-y-1 bg-black/40">
            <div className="text-xs font-medium text-white flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-neutral-400" />
              <span>Direct Range Streaming</span>
            </div>
            <p className="text-xs text-neutral-400 leading-normal">
              Playback leverages on-demand HTTP 206 progressive streams and embeds directly from authorized external endpoints.
            </p>
          </div>

          <div className="border border-neutral-800/80 rounded-xl p-3.5 space-y-1 bg-black/40">
            <div className="text-xs font-medium text-white flex items-center gap-1.5">
              <FileText className="w-3.5 h-3.5 text-neutral-400" />
              <span>Copyright Inquiries</span>
            </div>
            <p className="text-xs text-neutral-400 leading-normal">
              Because AIT does not host files, DMCA notices and removal requests must be addressed to the primary host provider.
            </p>
          </div>
        </div>
      </div>

      {/* Main Legal Content */}
      {isPrivacy ? (
        <div className="space-y-8 text-sm text-neutral-300 leading-relaxed divide-y divide-neutral-900">
          <section className="space-y-3 pt-2">
            <h2 className="text-lg font-semibold text-white tracking-tight">1. Overview & Data Minimization</h2>
            <p>
              Your privacy is paramount. Alive Internet Theory (AIT) is designed with a strict data-minimization philosophy: we only collect the minimum information necessary to authenticate your account, maintain your personal watch progress, and securely save your bookmarks and custom playback settings.
            </p>
            <p>
              We do not sell, rent, monetize, or trade your personal information to advertisers or data brokers. There are no tracking pixels or cross-site behavioral telemetry scripts embedded in AIT.
            </p>
          </section>

          <section className="space-y-3 pt-6">
            <h2 className="text-lg font-semibold text-white tracking-tight">2. Information We Process</h2>
            <p>When you use AIT, the following data may be processed:</p>
            <ul className="list-disc pl-5 space-y-1.5 text-neutral-400">
              <li>
                <strong className="text-neutral-200">Firebase Authentication Data:</strong> When signing in with Google via Firebase Auth, we receive your email address, display name, user ID (UID), and profile avatar URL to establish your profile.
              </li>
              <li>
                <strong className="text-neutral-200">User Library & Progress:</strong> Your saved watchlist (bookmarks), favorites, playback timestamps (for resume and continue watching), and playback speed preferences are stored in your private Firestore user profile (<code className="text-xs bg-neutral-900 px-1.5 py-0.5 rounded text-neutral-300">/users/{'{uid}'}/library</code>).
              </li>
              <li>
                <strong className="text-neutral-200">Search History:</strong> Recent search terms you submit are saved to your private search history so you can quickly revisit past queries. You can clear these entries at any time.
              </li>
              <li>
                <strong className="text-neutral-200">Personal Media Server Metadata:</strong> If you connect an external Jellyfin server, the server address and session auth token are stored within your private user record. Your personal server password is never logged or stored in plaintext.
              </li>
            </ul>
          </section>

          <section className="space-y-3 pt-6">
            <h2 className="text-lg font-semibold text-white tracking-tight">3. Stream Aggregator & Proxying Architecture</h2>
            <p>
              AIT acts as a streaming gateway. When you request playback of an external direct-download or HLS stream:
            </p>
            <ul className="list-disc pl-5 space-y-1.5 text-neutral-400">
              <li>Media data is piped progressively through our streaming engine using standard HTTP Range requests (HTTP 206 Partial Content).</li>
              <li>The server does not download, cache, or store complete video files on disk. Data is streamed in-flight directly to your browser player.</li>
              <li>Underlying provider URLs and source tokens are sealed with cryptographic signatures (AES-256-GCM) so raw external links are never exposed in public DOM attributes or client requests.</li>
            </ul>
          </section>

          <section className="space-y-3 pt-6">
            <h2 className="text-lg font-semibold text-white tracking-tight">4. Security & Access Control (RBAC)</h2>
            <p>
              All user records are isolated via hardened Cloud Firestore Security Rules. User profiles, watch history, bookmarks, and private server tokens can only be read and updated by the authenticated account owner (<code className="text-xs bg-neutral-900 px-1.5 py-0.5 rounded text-neutral-300">request.auth.uid == userId</code>) or authorized system administrators. Public catalog queries access only sanitized titles, descriptions, genres, and sealed streaming references.
            </p>
          </section>

          <section className="space-y-3 pt-6">
            <h2 className="text-lg font-semibold text-white tracking-tight">5. User Control & Data Deletion</h2>
            <p>
              You maintain full sovereignty over your data. You may at any time:
            </p>
            <ul className="list-disc pl-5 space-y-1.5 text-neutral-400">
              <li>Delete individual search history items or clear your entire search log.</li>
              <li>Remove bookmarks, favorites, and continue watching progress from your Library.</li>
              <li>Disconnect external Jellyfin server integrations.</li>
              <li>Sign out or request complete profile deletion by contacting platform administration.</li>
            </ul>
          </section>

          <section className="space-y-3 pt-6">
            <h2 className="text-lg font-semibold text-white tracking-tight">6. Policy Updates & Contact</h2>
            <p>
              We may update this Privacy Policy from time to time to reflect platform enhancements or regulatory requirements. Continued use of AIT after updates implies acceptance of the revised terms.
            </p>
            <p className="text-xs text-neutral-400">
              Questions regarding privacy can be directed to the administrator at <span className="text-white">sapnalalwani0000@gmail.com</span> or <span className="text-white">tanishqlalwani202@gmail.com</span>.
            </p>
          </section>
        </div>
      ) : (
        <div className="space-y-8 text-sm text-neutral-300 leading-relaxed divide-y divide-neutral-900">
          <section className="space-y-3 pt-2">
            <h2 className="text-lg font-semibold text-white tracking-tight">1. Acceptance of Terms</h2>
            <p>
              By accessing, browsing, registering for, or using the Alive Internet Theory (AIT) platform, you agree to be bound by these Terms of Service. If you do not agree to these terms, you must not use the platform.
            </p>
          </section>

          <section className="space-y-3 pt-6">
            <h2 className="text-lg font-semibold text-white tracking-tight">2. Nature of Service: Stream Aggregation Only</h2>
            <p>
              <strong className="text-white">AIT is solely a media indexing and stream aggregation application.</strong>
            </p>
            <ul className="list-disc pl-5 space-y-1.5 text-neutral-400">
              <li>
                AIT does not own, manufacture, license, produce, upload, host, or store any of the video files, audio tracks, streams, television series, films, or PDF materials indexed on the platform.
              </li>
              <li>
                All catalog entries, thumbnails, metadata, and media playback references are aggregated from publicly available external APIs (such as The Movie Database — TMDB), authorized external source providers, third-party content hosts, or private user servers.
              </li>
              <li>
                Playback is executed by passing streaming pointers or embedding media directly from third-party hosting servers. AIT does not maintain an archive or copy of any copyrighted material.
              </li>
            </ul>
          </section>

          <section className="space-y-3 pt-6">
            <h2 className="text-lg font-semibold text-white tracking-tight">3. Third-Party Links & Content Disclaimers</h2>
            <p>
              Because media streams originate from independent third-party servers outside of AIT&apos;s control:
            </p>
            <ul className="list-disc pl-5 space-y-1.5 text-neutral-400">
              <li>AIT makes no warranties, representations, or endorsements regarding the uptime, availability, legality, accuracy, or quality of external streaming sources.</li>
              <li>External links may change, expire, or become restricted based on geographic location, network conditions, or the policies of the third-party provider.</li>
              <li>AIT is not liable for any content, advertising, products, or other materials available on or via external sources.</li>
            </ul>
          </section>

          <section className="space-y-3 pt-6">
            <h2 className="text-lg font-semibold text-white tracking-tight">4. User-Connected Media Servers (e.g., Jellyfin)</h2>
            <p>
              AIT allows registered users to link their own private media servers (such as Jellyfin) for unified viewing. When connecting a personal media server, you represent and warrant that:
            </p>
            <ul className="list-disc pl-5 space-y-1.5 text-neutral-400">
              <li>You possess all necessary rights, licenses, and permissions to access and stream the media stored on that server.</li>
              <li>You will not use AIT&apos;s interface to distribute or stream unlawful, infringing, or unauthorized files.</li>
              <li>You are solely responsible for keeping your server credentials and network security configurations safe.</li>
            </ul>
          </section>

          <section className="space-y-3 pt-6">
            <h2 className="text-lg font-semibold text-white tracking-tight">5. Copyright Infringement & DMCA Policy</h2>
            <p>
              AIT respects the intellectual property rights of creators and content owners. Because AIT does not host, store, or cache media files on its servers:
            </p>
            <ul className="list-disc pl-5 space-y-1.5 text-neutral-400">
              <li>
                Takedown requests or copyright infringement complaints regarding specific media files should be sent directly to the web host, CDN, or streaming server hosting the content in question.
              </li>
              <li>
                If you are a copyright holder or authorized representative and wish to request the removal of a catalog index entry or search result pointer from AIT, you may submit a formal request with identifying details to <span className="text-white">sapnalalwani0000@gmail.com</span> or <span className="text-white">tanishqlalwani202@gmail.com</span>. We will review and purge any matching index pointers promptly.
              </li>
            </ul>
          </section>

          <section className="space-y-3 pt-6">
            <h2 className="text-lg font-semibold text-white tracking-tight">6. Limitation of Liability & &quot;As-Is&quot; Provision</h2>
            <p>
              The AIT platform, streaming engine, and all aggregated materials are provided strictly on an &quot;as is&quot; and &quot;as available&quot; basis without warranties of any kind, whether express or implied. To the maximum extent permitted by applicable law, AIT disclaims all liability for any direct, indirect, incidental, special, or consequential damages resulting from the use or inability to use the service, including external stream interruptions or errors.
            </p>
          </section>

          <section className="space-y-3 pt-6">
            <h2 className="text-lg font-semibold text-white tracking-tight">7. Modifications & Termination</h2>
            <p>
              AIT reserves the right to modify, suspend, or discontinue any feature, catalog section, or index category at any time without notice. We may also suspend or terminate access for any user account engaging in abusive behavior, security tampering, or unauthorized administrative actions.
            </p>
          </section>
        </div>
      )}

      {/* Direct Contact & Safe Harbor Footer */}
      <div className="border-t border-neutral-900 pt-6 flex flex-wrap items-center justify-between gap-4 text-xs text-neutral-500">
        <div>
          Last updated: December 2026 · Alive Internet Theory (AIT)
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => onNavigate(isPrivacy ? 'terms' : 'privacy')}
            className="hover:text-white transition-colors flex items-center gap-1"
          >
            <span>Switch to {isPrivacy ? 'Terms of Service' : 'Privacy Policy'}</span>
            <ExternalLink className="w-3 h-3" />
          </button>
        </div>
      </div>
    </div>
  );
};
