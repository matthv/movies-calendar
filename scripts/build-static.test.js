import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectSite, escapeHtml, monthRange, monthsAround, prerenderFiles, readCache, renderPage, sitemapPaths, sitemapXml,
  trimMovie, updateCache, writeCache,
} from './build-static.mjs';
import { MOVIE, mockTmdb } from '../src/test/fixtures';

const TODAY = new Date(2026, 9, 11);

const TEMPLATE = `<!doctype html>
<html lang="fr">
  <head>
    <meta name="description" content="Les films les plus populaires, mois par mois, avec The Movie Database.">
    <title>Movies Calendar</title>
    <script type="module" crossorigin src="/assets/index-abc.js"></script>
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`;

const DISCOVER = [
  { id: 1, title: 'Été Indien', overview: 'Un été.', release_date: '2026-10-02' },
  { id: 550, title: 'Fight Club', overview: 'Le narrateur...', release_date: '1999-10-15' },
  { id: 3, title: 'Sans synopsis', overview: '', release_date: '2026-10-03' },
];

// Only October 2026 has movies
const discover = (params) => ({ results: params.get('primary_release_date.gte') === '2026-10-01' ? DISCOVER : [] });

function mockSite() {
  return mockTmdb({
    'discover/movie': discover,
    'movie/1': { ...DISCOVER[0], credits: { cast: [], crew: [] } },
    'movie/550': MOVIE,
  });
}

describe('mois et sitemap', () => {
  it('liste les mois autour d aujourd hui, a cheval sur les annees', () => {
    const months = monthsAround(TODAY, 10, 3);
    expect(months[0]).toBe('2025-12');
    expect(months.at(-1)).toBe('2027-01');
    expect(months).toHaveLength(14);
  });

  it('calcule le dernier jour du mois', () => {
    expect(monthRange('2028-02')).toEqual(['2028-02-01', '2028-02-29']);
    expect(monthRange('2026-12')).toEqual(['2026-12-01', '2026-12-31']);
  });

  it('ajoute les films indexables de chaque mois, sans doublon', async () => {
    const fetchSpy = mockSite();
    const site = await collectSite({ apiKey: 'k', today: TODAY, delay: 0 });
    const paths = sitemapPaths(site);

    expect(paths[0]).toBe('/');
    expect(paths).not.toContain('/?mois=2026-10');
    expect(paths).toContain('/?mois=2026-09');
    expect(paths).toContain('/movie/1/ete-indien');
    expect(paths.filter((path) => path.startsWith('/movie/'))).toEqual(['/movie/1/ete-indien', '/movie/550/fight-club']);
    // 19 months, then the details of the two indexable movies, once each
    expect(fetchSpy).toHaveBeenCalledTimes(21);
  });

  it('garde un film dont le detail echoue, sans le pre-rendre', async () => {
    mockTmdb({ 'discover/movie': discover, 'movie/550': MOVIE });
    const warn = vi.fn();
    const site = await collectSite({ apiKey: 'k', today: TODAY, delay: 0, warn });

    expect(sitemapPaths(site)).toContain('/movie/1/ete-indien');
    expect(Object.keys(prerenderFiles(TEMPLATE, site))).not.toContain('movie/1/ete-indien.html');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/movie 1: .*HTTP 404/));
  });

  it('garde les pages de mois si TMDB echoue', async () => {
    mockTmdb({});
    const warn = vi.fn();
    const site = await collectSite({ apiKey: 'k', today: TODAY, delay: 0, warn });

    expect(site.complete).toBe(false);
    expect(sitemapPaths(site)).toHaveLength(19);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/HTTP 404/));
  });

  it('produit un XML avec des URLs absolues echappees', () => {
    const xml = sitemapXml(['/', '/?mois=2026-09&x=1']);
    expect(xml).toContain('<loc>https://www.movies-calendar.com/</loc>');
    expect(xml).toContain('<loc>https://www.movies-calendar.com/?mois=2026-09&amp;x=1</loc>');
  });
});

describe('pre-rendu', () => {
  it('echappe le HTML', () => {
    expect(escapeHtml('<b>"Tom & Jerry\'s"</b>')).toBe('&lt;b&gt;&quot;Tom &amp; Jerry&#39;s&quot;&lt;/b&gt;');
  });

  it('remplit le gabarit sans toucher aux bundles', () => {
    const html = renderPage(TEMPLATE, { title: 'A <b>', description: 'Desc', path: '/movie/1/a' }, '<p>x</p>');

    expect(html).toContain('<title>A &lt;b&gt; – Movies Calendar</title>');
    expect(html).toContain('<meta name="description" content="Desc">');
    expect(html).toContain('<link rel="canonical" href="https://www.movies-calendar.com/movie/1/a">');
    expect(html).toContain('<meta property="og:image" content="https://www.movies-calendar.com/logo-big.png">');
    expect(html).toContain('<div id="root"><p>x</p></div>');
    expect(html).toContain('src="/assets/index-abc.js"');
    expect(html.match(/<title>/g)).toHaveLength(1);
  });

  it('refuse un gabarit inattendu', () => {
    expect(() => renderPage('<html></html>', { path: '/' }, '')).toThrow(/not found/);
  });

  it('ecrit une page par film et par mois, et l accueil', async () => {
    mockSite();
    const files = prerenderFiles(TEMPLATE, await collectSite({ apiKey: 'k', today: TODAY, delay: 0 }));

    const fightClub = files['movie/550/fight-club.html'];
    expect(fightClub).toContain('<title>Fight Club (1999) – Movies Calendar</title>');
    expect(fightClub).toContain('<link rel="canonical" href="https://www.movies-calendar.com/movie/550/fight-club">');
    expect(fightClub).toContain('<h1>Fight Club</h1>');
    expect(fightClub).toContain('<p>Le narrateur...</p>');
    expect(fightClub).toContain('<p>David Fincher</p>');
    expect(fightClub).toContain('<li>Edward Norton (Narrator)</li>');
    expect(fightClub).toContain('Sortie en France : 10/11/1999');
    expect(fightClub).toContain('<a href="/?mois=1999-10">Films les plus populaires en octobre 1999</a>');

    expect(files['home.html']).toContain('<link rel="canonical" href="https://www.movies-calendar.com/">');
    expect(files['home.html']).toContain('<h1>Les films les plus populaires en octobre 2026</h1>');
    expect(files['home.html']).toContain('<a href="/movie/1/ete-indien">Été Indien</a> (2026)');
    expect(files['mois/2026-09.html']).toContain('<link rel="canonical" href="https://www.movies-calendar.com/?mois=2026-09">');
    expect(Object.keys(files).filter((file) => file.startsWith('mois/'))).toHaveLength(19);
    expect(Object.keys(files).filter((file) => file.startsWith('movie/'))).toHaveLength(4);
    expect(files['movie/550.html']).toBe(fightClub);
  });
});

describe('cache des fiches deja pre-rendues', () => {
  const OLD = { id: 77, title: 'Sorti du top', overview: 'Encore indexable.', release_date: '2026-09-04' };
  const cached = (fetchedAt, movie) => ({ fetchedAt, movie });

  it('garde une fiche sortie du top 20, dans le sitemap et pre-rendue', async () => {
    mockSite();
    const site = await collectSite({ apiKey: 'k', today: TODAY, delay: 0 });
    const { cache, retained } = await updateCache({
      apiKey: 'k', site, today: TODAY, refresh: 0, cache: { 77: cached('2026-10-10', trimMovie(OLD)) },
    });
    site.retained = retained;

    expect(retained.map((movie) => movie.id)).toEqual([77]);
    expect(sitemapPaths(site)).toContain('/movie/77/sorti-du-top');
    const files = prerenderFiles(TEMPLATE, site);
    expect(files['movie/77/sorti-du-top.html']).toContain('<link rel="canonical" href="https://www.movies-calendar.com/movie/77/sorti-du-top">');
    // Month pages keep their top list only
    expect(files['mois/2026-09.html']).not.toContain('Sorti du top');
    // Today's movies are cached with today's details
    expect(cache[550]).toMatchObject({ fetchedAt: '2026-10-10', movie: { title: 'Fight Club' } });
    expect(cache[550].movie.credits.crew).toEqual([
      { name: 'David Fincher', job: 'Director' }, { name: 'Jim Uhls', job: 'Screenplay' },
    ]);
  });

  it('pre-rend en noindex, hors sitemap, une fiche en cache sans synopsis', async () => {
    const site = { current: '2026-10', months: [] };
    const { retained } = await updateCache({
      apiKey: 'k', site, today: TODAY, refresh: 0, cache: { 9: cached('2026-10-01', trimMovie({ id: 9, title: 'Muet', overview: '' })) },
    });
    site.retained = retained;

    expect(sitemapPaths(site)).not.toContain('/movie/9/muet');
    const html = prerenderFiles(TEMPLATE, site)['movie/9/muet.html'];
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain('<link rel="canonical" href="https://www.movies-calendar.com/movie/9/muet">');
    expect(html).not.toContain('Synopsis');
  });

  it('rafraichit les plus anciennes et celles jamais chargees, et retire celles disparues de TMDB', async () => {
    const fetchSpy = mockTmdb({
      'movie/10': { id: 10, title: 'Seed', overview: 'Chargee.' },
      'movie/11': { id: 11, title: 'Vieille', overview: 'Mise a jour.' },
    });
    const site = { months: [] };
    const { cache, retained } = await updateCache({
      apiKey: 'k', site, today: TODAY, refresh: 2,
      cache: {
        10: { fetchedAt: null },
        11: cached('2026-01-01', { id: 11, title: 'Vieille', overview: 'Avant.' }),
        12: cached('2026-02-01', { id: 12, title: 'Supprimee', overview: 'x' }),
        13: cached('2026-03-01', { id: 13, title: 'Pas encore', overview: 'x' }),
        14: cached('2026-09-01', { id: 14, title: 'Recente', overview: 'Pas rechargee.' }),
      },
    });

    // The seed + the 2 oldest (11, and 12 gone from TMDB); 13 waits its turn
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(cache[10].movie.overview).toBe('Chargee.');
    expect(cache[11]).toMatchObject({ fetchedAt: '2026-10-10', movie: { overview: 'Mise a jour.' } });
    expect(cache[12]).toBeUndefined();
    expect(cache[13].fetchedAt).toBe('2026-03-01');
    expect(cache[14].fetchedAt).toBe('2026-09-01');
    expect(retained.map((movie) => movie.id).sort()).toEqual([10, 11, 13, 14]);
  });

  it('garde une fiche en cache si TMDB est en erreur', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 500 }));
    const warn = vi.fn();
    const { cache, retained } = await updateCache({
      apiKey: 'k', site: { months: [] }, today: TODAY, warn,
      cache: { 11: cached('2026-01-01', { id: 11, title: 'Vieille', overview: 'Avant.' }), 10: { fetchedAt: null } },
    });

    expect(cache[11].fetchedAt).toBe('2026-01-01');
    expect(cache[10]).toEqual({ fetchedAt: null });
    expect(retained.map((movie) => movie.id)).toEqual([11]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/cached movie 11: .*HTTP 500/));
  });

  it('pre-rend un film du top depuis le cache si son detail echoue', async () => {
    mockTmdb({ 'discover/movie': discover, 'movie/550': MOVIE });
    const site = await collectSite({ apiKey: 'k', today: TODAY, delay: 0, warn: vi.fn() });
    await updateCache({
      apiKey: 'k', site, today: TODAY, cache: { 1: cached('2026-10-01', trimMovie({ ...DISCOVER[0], credits: { cast: [], crew: [] } })) },
    });

    expect(Object.keys(prerenderFiles(TEMPLATE, site))).toContain('movie/1/ete-indien.html');
  });

  it('lit et ecrit le fichier, et ignore un fichier illisible', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-cache-'));
    try {
      const file = join(dir, 'sub', 'movies.json');
      expect(readCache(file)).toEqual({});
      writeCache(file, { 1: { fetchedAt: null } });
      expect(readCache(file)).toEqual({ 1: { fetchedAt: null } });

      const warn = vi.fn();
      writeFileSync(file, '{"movies":');
      expect(readCache(file, warn)).toEqual({});
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/unreadable cache/));
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
