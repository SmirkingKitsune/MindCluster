#include "mc/core.hpp"
#include <algorithm>
#include <boost/asio.hpp>
#include <boost/asio/ssl.hpp>
#include <boost/beast.hpp>
#include <boost/beast/ssl.hpp>
#include <cctype>
#include <condition_variable>
#include <iostream>
#include <mutex>
#include <optional>
#include <thread>
#include <utility>
#include <vector>
namespace mc {
namespace net = boost::asio;
namespace http = boost::beast::http;
namespace ssl = net::ssl;
using tcp = net::ip::tcp;
using Plain = boost::beast::tcp_stream;
using Secure = ssl::stream<Plain>;
// A connection stays open this long after a response for the client's next request.
// Clients that reuse connections, such as peers, should stop reusing them sooner.
constexpr auto kept_open = 30s;
// A new connection gets this long for its TLS handshake and first request header, and a
// request whose header has arrived gets this long for the rest.
constexpr auto reading = 20s;

// Runs each request on a thread of its own until its response ends. A stream holds its
// thread for as long as it runs, minutes for a generation. With a fixed pool, a few
// streams, such as generations forwarded between peers, took every thread, and short
// requests, peers' heartbeats among them, waited behind them. Threads are reused, and
// those idle for a minute end, except for a few kept ready.
class Threads {
    struct Job {
        std::function<void()> run;
        bool urgent = false;
    };
    struct Waiter {
        std::condition_variable wake;
        Job job;
    };
    struct State {
        std::mutex mu;
        std::condition_variable ended;
        // Idle threads, the most recent last. A job goes to the most recent, so threads
        // beyond what the load needs stay idle and end.
        std::vector<Waiter *> idle;
        size_t alive = 0;
        // Requests running, by kind.
        size_t running[2] = {0, 0};
        bool stopping = false;
    };
    static constexpr size_t ready = 8;
    // Heartbeats and conversation leases are quick, and a peer that misses them looks
    // offline. They may run this many at once beyond the limit.
    static constexpr size_t reserve = 64;
    std::shared_ptr<State> s = std::make_shared<State>();
    size_t limit;
    static void run(const std::shared_ptr<State> &s, Job job) {
        Waiter me;
        std::unique_lock l(s->mu, std::defer_lock);
        // Waits for the next job. False when the thread should end.
        auto next = [&] {
            while (!s->stopping) {
                s->idle.push_back(&me);
                me.wake.wait_for(l, 60s, [&] { return me.job.run || s->stopping; });
                if (me.job.run) {
                    job = std::move(me.job);
                    me.job = {};
                    return true;
                }
                std::erase(s->idle, &me);
                if (s->idle.size() >= ready)
                    return false;
            }
            return false;
        };
        for (;;) {
            try {
                job.run();
            } catch (...) {
            }
            // Release the request, and its connection, before this thread can count as ended.
            job.run = nullptr;
            l.lock();
            --s->running[job.urgent];
            if (!next())
                break;
            l.unlock();
        }
        --s->alive;
        s->ended.notify_all();
    }

  public:
    explicit Threads(size_t limit) : limit(limit) {}
    // Returns false, running nothing, when `limit` requests of the kind are running already.
    bool post(std::function<void()> run, bool urgent) {
        std::lock_guard l(s->mu);
        if (s->stopping || s->running[urgent] >= (urgent ? reserve : limit))
            return false;
        Job job{std::move(run), urgent};
        if (!s->idle.empty()) {
            auto waiter = s->idle.back();
            s->idle.pop_back();
            waiter->job = std::move(job);
            waiter->wake.notify_one();
        } else {
            try {
                std::thread([s = s, job = std::move(job)]() mutable {
                    Threads::run(s, std::move(job));
                }).detach();
            } catch (const std::system_error &) {
                return false;
            }
            ++s->alive;
        }
        ++s->running[urgent];
        return true;
    }
    // Waits for running requests to finish.
    void join() {
        std::unique_lock l(s->mu);
        s->stopping = true;
        for (auto waiter : s->idle)
            waiter->wake.notify_one();
        s->ended.wait(l, [&] { return s->alive == 0; });
    }
};

// Decodes %XX escapes in a URL path or query component. In a query, '+' is a space. A
// path may not encode '/', which would change how it splits into segments.
static string decode(std::string_view in, bool query) {
    string out;
    out.reserve(in.size());
    for (size_t i = 0; i < in.size(); ++i) {
        if (in[i] == '+' && query) {
            out += ' ';
        } else if (in[i] != '%') {
            out += in[i];
        } else {
            require(i + 2 < in.size() && std::isxdigit((unsigned char)in[i + 1]) &&
                        std::isxdigit((unsigned char)in[i + 2]),
                    "Malformed percent-encoding in the URL");
            char c = char(std::stoi(string(in.substr(i + 1, 2)), nullptr, 16));
            require(c != '\0', "The URL contains an encoded NUL");
            require(query || c != '/', "The URL path contains an encoded slash");
            out += c;
            i += 2;
        }
    }
    return out;
}
static Request parse(http::request<http::string_body> &req, bool local, bool peer) {
    Request r;
    r.local = local;
    r.peer = peer;
    r.method = string(req.method_string());
    std::string_view t(req.target().data(), req.target().size());
    auto q = t.find('?');
    r.path = decode(t.substr(0, q), false);
    if (q != std::string_view::npos) {
        auto rest = t.substr(q + 1);
        while (!rest.empty()) {
            auto pair = rest.substr(0, rest.find('&'));
            rest.remove_prefix(std::min(rest.size(), pair.size() + 1));
            if (pair.empty())
                continue;
            // A key without '=' has an empty value. A repeated key keeps its last value.
            auto i = pair.find('=');
            r.query[decode(pair.substr(0, i), true)] =
                i == std::string_view::npos ? "" : decode(pair.substr(i + 1), true);
        }
    }
    for (auto &h : req) {
        auto key = string(h.name_string());
        std::transform(key.begin(), key.end(), key.begin(), ::tolower);
        r.headers[key] = string(h.value());
    }
    if ((peer && r.path == "/gateway") ||
        boost::beast::iequals(boost::beast::string_view(r.headers["content-type"]).substr(0, 19),
                              "multipart/form-data")) {
        r.bytes = std::move(req.body());
        r.body = J::object();
        return r;
    }
    r.body = req.body().empty() ? J::object() : J::parse(req.body());
    require(r.body.is_object(), "Expected an object");
    return r;
}
template <class Stream> struct Session : std::enable_shared_from_this<Session<Stream>> {
    Stream socket;
    Threads &threads;
    Handler handle;
    boost::beast::flat_buffer buf;
    std::optional<http::request_parser<http::string_body>> parser;
    static constexpr bool peer = std::is_same_v<Stream, Secure>;
    template <class... Args>
    Session(Threads &t, Handler h, Args &&...a)
        : socket(std::forward<Args>(a)...), threads(t), handle(std::move(h)) {}
    void start() {
        auto self = this->shared_from_this();
        // The TLS handshake and the first request's header share one limit.
        boost::beast::get_lowest_layer(socket).expires_after(reading);
        if constexpr (peer)
            socket.async_handshake(ssl::stream_base::server, [self](auto ec) {
                if (!ec)
                    self->read();
            });
        else
            read();
    }
    void read() {
        auto self = this->shared_from_this();
        parser.emplace();
        parser->body_limit(64 * 1024 * 1024);
        http::async_read_header(socket, buf, *parser, [self](auto ec, auto) {
            if (ec)
                return;
            boost::beast::get_lowest_layer(self->socket).expires_after(reading);
            http::async_read(self->socket, self->buf, *self->parser, [self](auto ec, auto) {
                if (!ec && !self->threads.post([self] { self->respond(); }, self->urgent()))
                    self->busy();
            });
        });
    }
    // A peer's heartbeat and conversation leases, which have threads of their own.
    bool urgent() {
        if constexpr (!peer)
            return false;
        auto target = parser->get().target();
        auto path = target.substr(0, target.find('?'));
        return path == "/sync" || path == "/lock" || path == "/unlock";
    }
    // Answers at once, without a thread, when every request thread is taken.
    void busy() {
        auto self = this->shared_from_this();
        auto body = Error(503, "busy", "Too many requests in progress").body().dump();
        auto out = std::make_shared<string>(
            "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nCache-Control: "
            "no-store\r\nRetry-After: 1\r\nConnection: close\r\nContent-Length: " +
            std::to_string(body.size()) + "\r\n\r\n" + body);
        net::async_write(socket, net::buffer(*out), [self, out](auto ec, auto) {
            if (!ec)
                self->close();
        });
    }
    void close() {
        if constexpr (peer) {
            SSL_set_shutdown(socket.native_handle(), SSL_RECEIVED_SHUTDOWN);
            boost::system::error_code ec;
            socket.shutdown(ec);
        }
        boost::system::error_code ec;
        boost::beast::get_lowest_layer(socket).socket().shutdown(tcp::socket::shutdown_send, ec);
    }
    void respond() try {
        auto &tcp_socket = boost::beast::get_lowest_layer(socket).socket();
        timeval time{30, 0};
        setsockopt(tcp_socket.native_handle(), SOL_SOCKET, SO_SNDTIMEO, &time, sizeof(time));
        bool streaming = false, forwarding = false;
        WireSink forward = [&](int status, const Headers &headers, std::string_view bytes) {
            if (!forwarding) {
                http::response<http::empty_body> out{static_cast<http::status>(status), 11};
                for (const auto &[name, value] : headers)
                    out.set(name, value);
                out.set(http::field::cache_control, "no-store");
                out.keep_alive(false);
                out.chunked(true);
                http::response_serializer<http::empty_body> serializer(out);
                http::write_header(socket, serializer);
                forwarding = true;
            }
            if (!bytes.empty())
                net::write(socket, http::make_chunk(net::buffer(bytes.data(), bytes.size())));
        };
        Sink emit = [&](const string &data) {
            if (!streaming) {
                string hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: "
                             "no-store\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n";
                net::write(socket, net::buffer(hdr));
                streaming = true;
            }
            auto event = J::parse(data);
            string s = "event: " + event.value("type", "message") + "\ndata: " + data + "\n\n";
            net::write(socket, http::make_chunk(net::buffer(s)));
        };
        auto process = [&]() -> Reply {
            try {
                auto r = parse(parser->get(), tcp_socket.remote_endpoint().address().is_loopback(),
                               peer);
                if constexpr (peer)
                    if (auto cert = SSL_get1_peer_certificate(socket.native_handle())) {
                        std::unique_ptr<X509, decltype(&X509_free)> held(cert, X509_free);
                        if (auto key = X509_get0_pubkey(cert))
                            r.caller = key_pin(key);
                    }
                r.wire = forward;
                return handle(r, emit);
            } catch (const Error &e) {
                if (e.retry_after > 0)
                    return WireReply{e.status,
                                     {{"Content-Type", "application/json"},
                                      {"Retry-After", std::to_string(e.retry_after)}},
                                     e.body().dump()};
                return {e.status, e.body()};
            } catch (const J::out_of_range &e) {
                // A required field is absent. Name it, as nlohmann reports it: key 'name' not
                // found.
                string what = e.what(), field;
                auto start = what.find("key '"), end = what.rfind("' not found");
                if (e.id == 403 && start != string::npos && end != string::npos && end > start + 5)
                    field = what.substr(start + 5, end - start - 5);
                if (!field.empty())
                    return {400, Error(400, "missing_required_parameter",
                                       "Missing required parameter: " + field, field)
                                     .body()};
                return {400, Error(400, "invalid_request", "Invalid JSON or field type").body()};
            } catch (const J::exception &) {
                return {400, Error(400, "invalid_request", "Invalid JSON or field type").body()};
            } catch (const std::exception &) {
                return {500, Error(500, "internal_error", "Unable to complete request").body()};
            }
        };
        auto r = process();
        // Streams end with the connection. Other responses leave it open for the next
        // request unless the client asked to close it.
        bool again = false;
        if (forwarding) {
            if (r.status < 400)
                net::write(socket, http::make_chunk_last());
        } else if (streaming) {
            if (r.status >= 400) {
                auto e = r.body.at("error");
                e["type"] = "error";
                emit(e.dump());
            }
            net::write(socket, http::make_chunk_last());
        } else {
            http::response<http::string_body> out{static_cast<http::status>(r.status), 11};
            if (r.wire)
                for (const auto &[name, value] : r.wire->headers)
                    out.set(name, value);
            else
                out.set(http::field::content_type, "application/json");
            out.set(http::field::cache_control, "no-store");
            again = parser->get().keep_alive() && !exiting;
            out.keep_alive(again);
            if (again)
                out.set(http::field::keep_alive,
                        "timeout=" + std::to_string(std::chrono::seconds(kept_open).count()));
            out.body() = r.wire ? std::move(r.wire->bytes) : r.body.dump();
            out.prepare_payload();
            http::write(socket, out);
        }
        if (again) {
            boost::beast::get_lowest_layer(socket).expires_after(kept_open);
            read();
            return;
        }
        close();
    } catch (const std::exception &) {
    }
};
void run_server(const Config &c, Handler handler) {
    net::io_context io;
    // Each listener has its own threads, so clients of one never take the other's.
    Threads api_threads(c.request_threads), peer_threads(c.request_threads);
    ssl::context ctx(ssl::context::tls_server);
    SSL_CTX_set_min_proto_version(ctx.native_handle(), TLS1_3_VERSION);
    ctx.use_certificate_chain_file(c.dir / "cert.pem");
    ctx.use_private_key_file(c.dir / "key.pem", ssl::context::pem);
    // Ask peers for their certificate. Peers are self-signed and recognised by
    // public key, so accept any certificate here and check the pin per request.
    ctx.set_verify_mode(ssl::verify_peer);
    ctx.set_verify_callback([](bool, ssl::verify_context &) { return true; });
    tcp::acceptor api(
        io, {net::ip::make_address(c.options.value("bind", "127.0.0.1")), (unsigned short)c.port});
    tcp::acceptor peer(io, {net::ip::make_address(c.options.value("peer_bind", "127.0.0.1")),
                            (unsigned short)c.peer_port});
    struct Listener {
        tcp::acceptor &acceptor;
        net::steady_timer retry;
        bool failing = false;
    } listeners[] = {{api, net::steady_timer(io)}, {peer, net::steady_timer(io)}};
    std::function<void(Listener &)> listen = [&](Listener &l) {
        l.acceptor.async_accept([&](boost::system::error_code ec, tcp::socket s) {
            if (ec == net::error::operation_aborted)
                return;
            if (ec) {
                // Running out of descriptors or memory is usually temporary. Keep
                // the listener alive and retry instead of refusing all traffic.
                if (!l.failing) {
                    boost::system::error_code ignored;
                    std::cerr << "Cannot accept connections on "
                              << l.acceptor.local_endpoint(ignored) << ": " << ec.message()
                              << ", retrying\n";
                    l.failing = true;
                }
                l.retry.expires_after(100ms);
                l.retry.async_wait([&](boost::system::error_code wait) {
                    if (!wait)
                        listen(l);
                });
                return;
            }
            if (l.failing) {
                boost::system::error_code ignored;
                std::cerr << "Accepting connections again on " << l.acceptor.local_endpoint(ignored)
                          << "\n";
                l.failing = false;
            }
            // A response can take more than one write, its TLS records for example. On a
            // connection that stays open, Nagle's algorithm would hold back the last one
            // until the client's delayed acknowledgement, about 40 ms.
            boost::system::error_code ignored;
            s.set_option(tcp::no_delay(true), ignored);
            if (&l.acceptor == &api)
                std::make_shared<Session<Plain>>(api_threads, handler, std::move(s))->start();
            else
                std::make_shared<Session<Secure>>(peer_threads, handler, std::move(s), ctx)
                    ->start();
            listen(l);
        });
    };
    for (auto &l : listeners)
        listen(l);
    net::signal_set sig(io, SIGINT, SIGTERM);
    sig.async_wait([&](auto, int) {
        exiting = true;
        io.stop();
    });
    std::cerr << "MindCluster " << c.id << " listening on " << api.local_endpoint() << ", peer "
              << peer.local_endpoint() << "\n";
    io.run();
    api_threads.join();
    peer_threads.join();
}
} // namespace mc
