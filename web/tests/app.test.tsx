import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App } from '../src/App';

describe('App scaffold', () => {
  it('renders the Krikbuzz Live heading', () => {
    render(<App />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/Real-time cricket/i);
    expect(screen.getByText(/Krikbuzz Live/i)).toBeInTheDocument();
  });
});
