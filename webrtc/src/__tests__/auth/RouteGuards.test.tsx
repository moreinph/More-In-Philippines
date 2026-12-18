import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import api from '../../components/Utils/apiClient';
import ProtectedRoute from '../../components/Routes/ProtectedRoute';
import GuestOnlyRoute from '../../components/Routes/GuestOnlyRoute';
import { useTokenState } from '../../components/States/AuthStates';

// Mock the shared API client so route guard tests can control auth verification outcomes.
jest.mock('../../components/Utils/apiClient', () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
  },
}));

// Reuse one typed API mock so each test only sets the verification result it cares about.
const mockedApi = api as unknown as { get: jest.Mock };

// Show the current route so redirect assertions can verify where the guard sent the user.
function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

describe('Auth route guards', () => {
  beforeEach(() => {
    // Reset shared mock state so each test starts with a fresh auth check.
    mockedApi.get.mockReset();
    sessionStorage.clear();
    useTokenState.setState({ accessToken: null, npub: null, authContext: null });
  });

  it('renders protected content when bearer verification succeeds', async () => {
    // Arrange a successful bearer check, then confirm the protected route stays rendered.
    mockedApi.get.mockResolvedValue({ data: { message: 'Authorized access' } });

    render(
      <MemoryRouter initialEntries={['/home']}>
        <Routes>
          <Route
            path="/home"
            element={
              <ProtectedRoute fallbackPath="/login">
                <div>Protected home</div>
              </ProtectedRoute>
            }
          />
          <Route path="/login" element={<div>Login page</div>} />
        </Routes>
      </MemoryRouter>
    );

    // Protected content should be rendered for an authorized user.
    expect(await screen.findByText('Protected home')).toBeInTheDocument();
  });

  it('redirects protected content to the fallback when bearer verification fails', async () => {
    // Arrange a failed bearer check, then verify the protected route redirects to login.
    mockedApi.get.mockRejectedValue(new Error('unauthorized'));

    render(
      <MemoryRouter initialEntries={['/home']}>
        <Routes>
          <Route
            path="/home"
            element={
              <ProtectedRoute fallbackPath="/login">
                <div>Protected home</div>
              </ProtectedRoute>
            }
          />
          <Route path="/login" element={<><div>Login page</div><LocationDisplay /></>} />
        </Routes>
      </MemoryRouter>
    );

    // The guard should send the user to the fallback path.
    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent('/login');
    });
  });

  it('renders guest-only content when bearer verification fails', async () => {
    // Arrange a failed bearer check, then confirm the guest-only page still renders.
    mockedApi.get.mockRejectedValue(new Error('unauthorized'));

    render(
      <MemoryRouter initialEntries={['/login']}>
        <Routes>
          <Route
            path="/login"
            element={
              <GuestOnlyRoute fallbackPath="/home">
                <div>Guest login</div>
              </GuestOnlyRoute>
            }
          />
          <Route path="/home" element={<div>Home page</div>} />
        </Routes>
      </MemoryRouter>
    );

    // Guest content should stay visible for an unauthenticated user.
    expect(await screen.findByText('Guest login')).toBeInTheDocument();
  });

  it('redirects guest-only content away when bearer verification succeeds', async () => {
    // Arrange a successful bearer check, then verify the guest-only page redirects away.
    mockedApi.get.mockResolvedValue({ data: { message: 'Authorized access' } });

    render(
      <MemoryRouter initialEntries={['/login']}>
        <Routes>
          <Route
            path="/login"
            element={
              <GuestOnlyRoute fallbackPath="/home">
                <div>Guest login</div>
              </GuestOnlyRoute>
            }
          />
          <Route path="/home" element={<><div>Home page</div><LocationDisplay /></>} />
        </Routes>
      </MemoryRouter>
    );

    // Authorized users should be redirected to the fallback path.
    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent('/home');
    });
  });

  it('shows the 403 page, not a redirect, when a signed-in user has the wrong role', async () => {
    mockedApi.get.mockResolvedValue({ data: { role: 'client' } });
    render(
      <MemoryRouter initialEntries={['/lawyer/home']}>
        <Routes>
          <Route
            path="/lawyer/home"
            element={
              <ProtectedRoute fallbackPath="/login" allowedRoles={['lawyer']}>
                <div>Lawyer home</div>
              </ProtectedRoute>
            }
          />
          <Route path="/login" element={<div>Login page</div>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(screen.getByText('Error 403')).toBeInTheDocument();
    expect(screen.queryByText('Lawyer home')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with another account' }));
    expect(await screen.findByText('Login page')).toBeInTheDocument();
  });

  describe('a signed-in visitor sent to /login with a redirect', () => {
    function mountLogin(url: string) {
      render(
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route
              path="/login"
              element={
                <GuestOnlyRoute roleFallbacks={{ client: '/home', lawyer: '/admin/dashboard' }} fallbackPath="/">
                  <div>Guest login</div>
                </GuestOnlyRoute>
              }
            />
            <Route path="*" element={<LocationDisplay />} />
          </Routes>
        </MemoryRouter>,
      );
    }

    it('goes back to the page that asked, keeping the app prefix', async () => {
      mockedApi.get.mockResolvedValue({ data: { role: 'client' } });
      mountLogin('/login?redirect=%2Fapp%2Flawyers%2F7%2Fbookings&role=client');

      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/app/lawyers/7/bookings'));
    });

    it('ignores a redirect that leaves the site', async () => {
      mockedApi.get.mockResolvedValue({ data: { role: 'client' } });
      mountLogin('/login?redirect=%2F%2Fevil.example%2Fx&role=client');

      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/home'));
    });

    it('ignores a redirect meant for another role', async () => {
      mockedApi.get.mockResolvedValue({ data: { role: 'lawyer', approval_status: 'approved' } });
      mountLogin('/login?redirect=%2Fapp%2Flawyers%2F7%2Fbookings&role=client');

      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/admin/dashboard'));
    });

    it('still sends an unapproved lawyer to their profile', async () => {
      mockedApi.get.mockResolvedValue({ data: { role: 'lawyer', approval_status: 'pending' } });
      mountLogin('/login?redirect=%2Fadmin%2Fdashboard&role=lawyer');

      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/profile'));
    });
  });

  describe('restoring authContext on fresh tabs', () => {
    it('sets authContext to lawyer when ProtectedRoute silently restores a lawyer session', async () => {
      mockedApi.get.mockResolvedValue({ data: { role: 'lawyer', approval_status: 'approved' } });
      render(
        <MemoryRouter initialEntries={['/admin/dashboard']}>
          <Routes>
            <Route
              path="/admin/dashboard"
              element={
                <ProtectedRoute fallbackPath="/login" allowedRoles={['lawyer']} requireApproved>
                  <div>Lawyer dashboard</div>
                </ProtectedRoute>
              }
            />
          </Routes>
        </MemoryRouter>,
      );

      expect(await screen.findByText('Lawyer dashboard')).toBeInTheDocument();
      expect(sessionStorage.getItem('auth.activeContext')).toBe('lawyer');
      expect(useTokenState.getState().authContext).toBe('lawyer');
    });

    it('sets authContext to client when ProtectedRoute silently restores a client session', async () => {
      mockedApi.get.mockResolvedValue({ data: { role: 'client' } });
      render(
        <MemoryRouter initialEntries={['/home']}>
          <Routes>
            <Route
              path="/home"
              element={
                <ProtectedRoute fallbackPath="/login" allowedRoles={['client']}>
                  <div>Client home</div>
                </ProtectedRoute>
              }
            />
          </Routes>
        </MemoryRouter>,
      );

      expect(await screen.findByText('Client home')).toBeInTheDocument();
      expect(sessionStorage.getItem('auth.activeContext')).toBe('client');
      expect(useTokenState.getState().authContext).toBe('client');
    });

    it('does not set authContext when ProtectedRoute refuses a mismatched role', async () => {
      mockedApi.get.mockResolvedValue({ data: { role: 'client' } });
      render(
        <MemoryRouter initialEntries={['/admin/dashboard']}>
          <Routes>
            <Route
              path="/admin/dashboard"
              element={
                <ProtectedRoute fallbackPath="/login" allowedRoles={['lawyer']}>
                  <div>Lawyer dashboard</div>
                </ProtectedRoute>
              }
            />
          </Routes>
        </MemoryRouter>,
      );

      expect(await screen.findByText('Error 403')).toBeInTheDocument();
      expect(sessionStorage.getItem('auth.activeContext')).toBeNull();
    });
  });
});