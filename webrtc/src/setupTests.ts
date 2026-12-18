import '@testing-library/jest-dom';

import { useLoginState, useTokenState } from './components/States/AuthStates';
import { __setServerClockOffsetForTest } from './components/Utils/serverClock';

const alertMock = jest.fn();
const shouldSilenceConsole = process.env.DEBUG_TEST_LOGS !== 'true';

let consoleLogSpy: jest.SpyInstance | undefined;
let consoleInfoSpy: jest.SpyInstance | undefined;
let consoleWarnSpy: jest.SpyInstance | undefined;
let consoleErrorSpy: jest.SpyInstance | undefined;

Object.defineProperty(window, 'alert', {
  writable: true,
  value: alertMock,
});

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: jest.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    dispatchEvent: jest.fn(),
  })),
});

beforeEach(() => {
  jest.clearAllMocks();
  // Chat awaits a server-time measurement before publishing; pinned so no test reaches the network.
  __setServerClockOffsetForTest(0);

  // Optionally silence console output during tests to keep test output clean
  if (shouldSilenceConsole) {
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    consoleInfoSpy = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  }

  localStorage.clear();
  sessionStorage.clear();
  useLoginState.setState({
    formData: {
      email: '',
      password: '',
      nsec: '',
    },
  });
  useTokenState.setState({ accessToken: null, authContext: null });
  alertMock.mockReset();
  (window as Window & { nostr?: unknown }).nostr = undefined;
});

afterEach(() => {
  consoleLogSpy?.mockRestore();
  consoleInfoSpy?.mockRestore();
  consoleWarnSpy?.mockRestore();
  consoleErrorSpy?.mockRestore();
});