import { AdminNav } from '../components/AdminNav';

/** Every page here starts with the links to the other pages for running the archive. */
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <AdminNav />
      {children}
    </>
  );
}
