import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App } from '../src/App';

describe('App scaffold', () => {
  it('renders Krikbuzz Live header and loading/connecting state', () => {
    render(<App />);
    expect(screen.getByText(/Krikbuzz/i)).toBeInTheDocument();
    expect(screen.getByText(/Loading the live match centre/i)).toBeInTheDocument();
  });
});
