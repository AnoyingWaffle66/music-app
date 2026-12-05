use std::{
    io, thread,
    time::{Duration, Instant, SystemTime},
};

use serde::Deserialize;
use ureq::{
    Agent, Body, Error,
    config::ConfigBuilder,
    http::{HeaderMap, Response, StatusCode, Uri, header},
    typestate::AgentScope,
};
use uuid::Uuid;

const BASE_URL: &str = "https://musicbrainz.org";
const ARTIST_PATH: &str = "/ws/2/artist/";
const REQUEST_INTERVAL: Duration = Duration::from_secs(1);
const MAX_RETRIES: usize = 2;
const MAX_REDIRECTS: usize = 10;

pub struct Client {
    agent: Agent,
    next_request: Instant,
}

#[derive(Deserialize)]
struct Artist {
    name: String,
}

impl Client {
    pub fn new() -> Self {
        Self::new_with_agent(Agent::config_builder())
    }

    pub fn new_with_agent(config: ConfigBuilder<AgentScope>) -> Self {
        let config = config
            .user_agent(concat!(
                "music-app/",
                env!("CARGO_PKG_VERSION"),
                " (",
                env!("CARGO_PKG_REPOSITORY"),
                ")"
            ))
            .timeout_global(Some(Duration::from_secs(15)))
            .http_status_as_error(false)
            .max_redirects(0)
            .build();

        Self {
            agent: config.into(),
            next_request: Instant::now(),
        }
    }

    pub fn artist_name(&mut self, mbid: Uuid) -> Result<String, Error> {
        self.artist_name_with_base_url(BASE_URL, mbid)
    }

    pub fn artist_name_with_base_url(
        &mut self,
        base_url: &str,
        mut mbid: Uuid,
    ) -> Result<String, Error> {
        let mut retries = 0;
        let mut redirects = 0;
        loop {
            let mut response = match self.request_artist(base_url, mbid) {
                Err(error) if retries < MAX_RETRIES && retryable_transport_error(&error) => {
                    retries += 1;
                    continue;
                }
                result => result?,
            };

            let status = response.status();
            match status {
                StatusCode::OK => {
                    let body = response.body_mut().with_config().limit(10 * 1024 * 1024);
                    let artist: Artist =
                        serde_json::from_reader(body.reader()).map_err(io::Error::from)?;
                    if artist.name.is_empty() {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "empty artist name",
                        )
                        .into());
                    }
                    return Ok(artist.name);
                }
                StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
                    if retries < MAX_RETRIES =>
                {
                    retries += 1;
                }
                status if status.is_redirection() => {
                    if redirects == MAX_REDIRECTS {
                        return Err(Error::TooManyRedirects);
                    }
                    mbid = relocated_artist(response.headers()).ok_or(Error::RedirectFailed)?;
                    redirects += 1;
                }
                status => return Err(Error::StatusCode(status.as_u16())),
            }
        }
    }

    fn request_artist(&mut self, base_url: &str, mbid: Uuid) -> Result<Response<Body>, Error> {
        thread::sleep(self.next_request.saturating_duration_since(Instant::now()));

        let response = self
            .agent
            .get(format!("{base_url}{ARTIST_PATH}{mbid}"))
            .query("fmt", "json")
            .call();

        let delay = match &response {
            Ok(response)
                if matches!(
                    response.status(),
                    StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
                ) =>
            {
                retry_after(response.headers()).unwrap_or(Duration::from_secs(2))
            }
            _ => REQUEST_INTERVAL,
        };
        self.next_request = Instant::now() + delay.max(REQUEST_INTERVAL);
        response
    }
}

fn relocated_artist(headers: &HeaderMap) -> Option<Uuid> {
    let location: Uri = headers.get(header::LOCATION)?.to_str().ok()?.parse().ok()?;
    // Follow merged MBIDs using the original MusicBrainz endpoint and request format.
    location.path().strip_prefix(ARTIST_PATH)?.parse().ok()
}

fn retry_after(headers: &HeaderMap) -> Option<Duration> {
    let value = headers.get(header::RETRY_AFTER)?.to_str().ok()?;
    if let Ok(seconds) = value.parse::<u32>() {
        return Some(Duration::from_secs(seconds.into()));
    }
    let date = httpdate::parse_http_date(value).ok()?;
    Some(date.duration_since(SystemTime::now()).unwrap_or_default())
}

fn retryable_transport_error(error: &Error) -> bool {
    match error {
        Error::Timeout(_) => true,
        Error::Io(error) => matches!(
            error.kind(),
            io::ErrorKind::ConnectionReset | io::ErrorKind::UnexpectedEof
        ),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
    };

    use super::*;

    #[test]
    fn spaces_requests_and_honors_retry_after() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let mut client = Client::new_with_agent(Agent::config_builder().proxy(None));
        let artist = Uuid::from_u128(1);
        let missing = Uuid::from_u128(2);
        let canonical = Uuid::from_u128(3);

        let server = thread::spawn(move || {
            let mut artist_requests = 0;
            let mut requests = Vec::new();
            for _ in 0..4 {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let headers: Vec<_> = BufReader::new(&stream)
                    .lines()
                    .map(Result::unwrap)
                    .take_while(|line| !line.is_empty())
                    .collect();
                assert!(headers.iter().any(|line| {
                    line.to_ascii_lowercase()
                        .starts_with("user-agent: music-app/")
                        && line.contains(env!("CARGO_PKG_REPOSITORY"))
                }));
                let mbid: Uuid = headers[0]
                    .strip_prefix("GET /ws/2/artist/")
                    .unwrap()
                    .strip_suffix("?fmt=json HTTP/1.1")
                    .unwrap()
                    .parse()
                    .unwrap();
                let (status, extra_headers, body, cooldown) = if mbid == artist {
                    artist_requests += 1;
                    if artist_requests == 1 {
                        (
                            "503 Service Unavailable",
                            "Retry-After: 3\r\n".into(),
                            "",
                            Duration::from_secs(3),
                        )
                    } else {
                        (
                            "301 Moved Permanently",
                            format!("Location: {ARTIST_PATH}{canonical}?fmt=json\r\n"),
                            "",
                            REQUEST_INTERVAL,
                        )
                    }
                } else if mbid == missing {
                    ("404 Not Found", String::new(), "", REQUEST_INTERVAL)
                } else {
                    assert_eq!(mbid, canonical);
                    (
                        "200 OK",
                        String::new(),
                        r#"{"name":"Artist"}"#,
                        REQUEST_INTERVAL,
                    )
                };
                requests.push((Instant::now(), cooldown));
                write!(stream, "HTTP/1.1 {status}\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
            requests
        });

        assert_eq!(
            client.artist_name_with_base_url(&base_url, artist).unwrap(),
            "Artist"
        );
        assert!(matches!(
            client.artist_name_with_base_url(&base_url, missing),
            Err(Error::StatusCode(404))
        ));

        let requests = server.join().unwrap();
        for [(previous, cooldown), (next, _)] in requests.array_windows() {
            assert!(next.duration_since(*previous) >= *cooldown);
        }
    }
}
