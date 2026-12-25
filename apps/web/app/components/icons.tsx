/** Icon set — one consistent vector pack (lucide-react) so glyphs render identically
 *  across platforms (no emoji). The columns brand emblem stays a custom SVG. */
import {
  Download,
  Eye,
  Heart,
  LogIn,
  type LucideProps,
  Menu,
  MessageSquare,
  Search,
  Star,
  Upload,
  User,
  UserPlus,
} from 'lucide-react';
import type { SVGProps } from 'react';

export function ColumnsLogo(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 64 64" fill="currentColor" aria-hidden {...props}>
      <polygon points="32,6 60,20 4,20" />
      <rect x="6" y="22" width="52" height="4" />
      <rect x="11" y="28" width="5" height="23" />
      <rect x="22" y="28" width="5" height="23" />
      <rect x="37" y="28" width="5" height="23" />
      <rect x="48" y="28" width="5" height="23" />
      <rect x="5" y="53" width="54" height="5" />
    </svg>
  );
}

export const SearchIcon = (p: LucideProps) => <Search {...p} />;
export const MenuIcon = (p: LucideProps) => <Menu {...p} />;
export const UserIcon = (p: LucideProps) => <User {...p} />;
export const UploadIcon = (p: LucideProps) => <Upload {...p} />;
export const LogInIcon = (p: LucideProps) => <LogIn {...p} />;
export const UserPlusIcon = (p: LucideProps) => <UserPlus {...p} />;
export const HeartIcon = (p: LucideProps) => <Heart fill="currentColor" {...p} />;
export const EyeIcon = (p: LucideProps) => <Eye size={15} {...p} />;
export const StarIcon = (p: LucideProps) => <Star size={15} {...p} />;
export const CommentIcon = (p: LucideProps) => <MessageSquare size={15} {...p} />;
export const DownloadIcon = (p: LucideProps) => <Download size={15} {...p} />;
