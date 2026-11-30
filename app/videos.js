// Which files count as movies. Used by the app (host and friends) and by the room server,
// so a program or document can never be shared as "the movie".

const VIDEO_EXTENSIONS = ['mkv', 'mp4', 'm4v', 'mov', 'avi', 'webm', 'ts', 'm2ts', 'mts', 'wmv', 'mpg', 'mpeg'];

// Largest movie we accept (a 4K remux is ~60–90 GB).
const MAX_MOVIE_BYTES = 500 * 1024 ** 3;

function isVideoName(name) {
  const m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
  return !!m && VIDEO_EXTENSIONS.includes(m[1].toLowerCase());
}

function isValidMovie(movie) {
  return (
    !!movie &&
    isVideoName(movie.name) &&
    Number.isSafeInteger(movie.size) &&
    movie.size > 0 &&
    movie.size <= MAX_MOVIE_BYTES
  );
}

module.exports = { VIDEO_EXTENSIONS, MAX_MOVIE_BYTES, isVideoName, isValidMovie };
