import React, { useEffect } from 'react';
import { Link } from 'react-router-dom';
import Navigation from '../components/Navigation';
import Footer from '../components/Footer';

// Friendly client-side 404. Direct loads already get HTTP 404 + noindex from
// Netlify / the edge (see netlify.toml and prerender.ts). This is what the SPA
// paints into that shell, and what unknown /blog/:slug renders so we never
// client-redirect to /blog (a soft 404).
const NotFound: React.FC = () => {
  // Own title + noindex also for client-side navigation to an unknown route.
  useEffect(() => {
    const prevTitle = document.title;
    document.title = 'Page Not Found | Insightly';
    let robots = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
    const created = !robots;
    const prevRobots = robots?.getAttribute('content') ?? null;
    if (!robots) {
      robots = document.createElement('meta');
      robots.setAttribute('name', 'robots');
      document.head.appendChild(robots);
    }
    robots.setAttribute('content', 'noindex');
    return () => {
      document.title = prevTitle;
      if (created) robots?.remove();
      else if (prevRobots !== null) robots?.setAttribute('content', prevRobots);
    };
  }, []);
  return (
  <div className="min-h-screen bg-gray-50">
    <Navigation />
    <div className="flex flex-col items-center justify-center px-4 pt-32 pb-16 text-center">
      <h1 className="text-6xl font-extrabold text-gray-900 mb-4">404</h1>
      <p className="text-xl text-gray-600 mb-8">
        This page doesn't exist. Let's get you back on track.
      </p>
      <Link
        to="/"
        className="bg-blue-600 text-white px-8 py-3 rounded-lg font-semibold hover:bg-blue-700 transition-colors"
      >
        Back to Home
      </Link>
    </div>
    <Footer />
  </div>
);
};

export default NotFound;
