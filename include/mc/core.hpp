#pragma once
#include <atomic>
#include <chrono>
#include <filesystem>
#include <functional>
#include <map>
#include <mutex>
#include <nlohmann/json.hpp>
#include <optional>
#include <string>
#include <thread>
struct evp_pkey_st;
namespace mc {
using J = nlohmann::json;
using namespace std::chrono_literals;
using std::string;
namespace fs = std::filesystem;
using Sink = std::function<void(const string &)>;
using Headers = std::map<string, string>;
using WireSink = std::function<void(int, const Headers &, std::string_view)>;
struct Error : std::runtime_error {
    int status;
    string code;
    string param;        // the request field at fault, if any
    int retry_after = 0; // seconds, sent as Retry-After when set
    Error(int status, string code, string msg, string param = "")
        : std::runtime_error(msg), status(status), code(std::move(code)), param(std::move(param)) {}
    J body() const;
};
// An error in the shape the Anthropic Messages API reports it.
J anthropic_error(int status, const string &message);
void require(bool ok, string message, string code = "invalid_request", int status = 400);
int64_t now();
string random_id(string prefix = "", size_t bytes = 16);
string sha(std::string_view data);
bool same(const string &, const string &);
// Set once the daemon is asked to exit. Long-running work checks it and stops.
inline std::atomic<bool> exiting{false};
string read_file(const fs::path &);
void save(const fs::path &, const string &);
string secret(const fs::path &);
string home();
struct Request {
    // `route` stays what the client asked for when a named endpoint changes `path`.
    string method, path, route;
    Headers headers, query;
    J body;
    string bytes;
    WireSink wire;
    bool local = false, peer = false;
    // Public key pin of the TLS client certificate a peer presented, if any.
    string caller;
};
struct WireReply {
    int status;
    Headers headers;
    string bytes;
};
struct Reply {
    int status = 200;
    J body;
    std::optional<WireReply> wire;
    Reply(J j) : body(std::move(j)) {}
    Reply(int s, J j) : status(s), body(std::move(j)) {}
    Reply(WireReply r) : status(r.status), wire(std::move(r)) {}
};
using Handler = std::function<Reply(Request &, const Sink &)>;
struct Client {
    string url, token = "", pin = "";
    long timeout = 120000;
    Headers headers = {};
    // When set, `timeout` only limits the wait for the response to start. The
    // transfer then continues while data arrives at least every `idle` ms.
    long idle = 0;
    // Data directory whose cert.pem and key.pem identify this peer to pinned servers.
    string identity = "";
    Reply send(const string &method, const string &path, const J &body = nullptr,
               const Sink &lines = {}) const;
    J call(const string &path, const J &body, const Sink &lines = {}) const;
    WireReply forward(const string &method, const string &path, const string &body,
                      const string &content_type, const WireSink &stream = {}) const;
};
struct Config {
    fs::path dir;
    J options;
    string id, admin, peer_secret, pin, advertise;
    // What people call this machine: its hostname, unless `name` is set.
    string name;
    // The ID of the application key this machine's desktop uses.
    string application;
    // An address besides `bind` to serve applications on, or empty.
    string api_address;
    int port, peer_port;
    // Inference calls wait this long for a response. A stream ends after this much silence.
    long response_timeout, idle_timeout;
    // Requests each listener runs at once. A stream counts until it ends.
    int request_threads;
    Config(fs::path, J);
    J descriptor() const;
};
// A machine name as shown to people, or "" when a peer sent something else.
string machine_name(const J &);
// Whether the listener on `api_address` is up, and why not.
J network_listener();
void run_server(const Config &, Handler);
// "sha256//" plus the base64 SHA-256 of a public key's DER encoding, as curl pins it.
string key_pin(evp_pkey_st *);
} // namespace mc
