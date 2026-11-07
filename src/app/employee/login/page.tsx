import { redirect } from 'next/navigation';

export default async function EmployeeLoginPage(props: { searchParams: Promise<{ redirect?: string }> }) {
  const searchParams = await props.searchParams;
  const target = searchParams?.redirect;
  // Forward only internal absolute paths; otherwise land on plain /login.
  const safe = target && target.startsWith('/') && !target.startsWith('//') && !target.startsWith('/\\')
    ? target
    : null;
  redirect(safe ? `/login?redirect=${encodeURIComponent(safe)}` : '/login');
}
