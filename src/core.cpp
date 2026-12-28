#include "mc/core.hpp"
#include <algorithm>
#include <chrono>
#include <curl/curl.h>
#include <fstream>
#include <map>
#include <memory>
#include <mutex>
#include <openssl/evp.h>
#include <openssl/pem.h>
#include <openssl/rand.h>
#include <openssl/x509.h>
#include <unistd.h>
#include <utility>
#include <vector>
namespace mc {
J Error::body() const {
    return {{"error",
             {{"message", what()},
              {"code", code},
              {"type", status >= 500 ? "server_error" : "invalid_request_error"},
              {"param", param.empty() ? J(nullptr) : J(param)}}}};
}
J anthropic_error(int status, const string &message) {
    string type = status == 401   ? "authentication_error"
                  : status == 403 ? "permission_error"
                  : status == 404 ? "not_found_error"
                  : status == 409 ? "conflict_error"
                  : status == 413 ? "request_too_large"
                  : status == 429 ? "rate_limit_error"
                  : status == 503 ? "overloaded_error"
                  : status == 504 ? "timeout_error"
                  : status >= 500 ? "api_error"
                                  : "invalid_request_error";
    return {{"type", "error"}, {"error", {{"type", type}, {"message", message}}}};
}
void require(bool ok, string msg, string code, int status) {
    if (!ok)
        throw Error(status, code, msg);
}
int64_t now() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}
static string hex(const unsigned char *p, size_t n) {
    const char *t = "0123456789abcdef";
    string s;
    for (size_t i = 0; i < n; i++) {
        s += t[p[i] >> 4];
        s += t[p[i] & 15];
    }
    return s;
}
string random_id(string prefix, size_t bytes) {
    std::vector<unsigned char> b(bytes);
    if (RAND_bytes(b.data(), bytes) != 1)
        throw std::runtime_error("random generator failed");
    return prefix + hex(b.data(), bytes);
}
string sha(std::string_view data) {
    unsigned char h[32];
    EVP_Digest(data.data(), data.size(), h, nullptr, EVP_sha256(), nullptr);
    return hex(h, 32);
}
bool same(const string &a, const string &b) {
    return a.size() == b.size() && CRYPTO_memcmp(a.data(), b.data(), a.size()) == 0;
}
string read_file(const fs::path &p) {
    std::ifstream f(p);
    if (!f)
        throw std::runtime_error("Cannot read " + p.string());
    return {std::istreambuf_iterator<char>(f), {}};
}
// Writes to a temporary file named "<p>.<12 hex digits>", then renames it over p. A failed
// write removes the temporary file. Runtime removes any left by a daemon that was killed.
void save(const fs::path &p, const string &s) {
    auto temp = p.string() + "." + random_id("", 6);
    try {
        std::ofstream f(temp);
        f << s;
        f.close();
        if (!f)
            throw std::runtime_error("Cannot write " + temp);
        fs::permissions(temp, fs::perms::owner_read | fs::perms::owner_write);
        fs::rename(temp, p);
    } catch (...) {
        std::error_code ignored;
        fs::remove(temp, ignored);
        throw;
    }
}
string secret(const fs::path &p) {
    if (!fs::exists(p))
        save(p, random_id("", 32));
    return read_file(p);
}
string home() {
    if (auto d = getenv("MINDCLUSTER_HOME"))
        return d;
    return string(getenv("HOME") ? getenv("HOME") : ".") + "/.local/share/mindcluster";
}
static string identity(const fs::path &dir) {
    auto priv = dir / "key.pem", crt = dir / "cert.pem";
    if (!fs::exists(priv)) {
        auto pk = EVP_PKEY_Q_keygen(nullptr, nullptr, "EC", "prime256v1");
        if (!pk)
            throw std::runtime_error("Key generation failed");
        auto key = BIO_new(BIO_s_mem());
        PEM_write_bio_PrivateKey(key, pk, nullptr, nullptr, 0, nullptr, nullptr);
        char *data;
        auto n = BIO_get_mem_data(key, &data);
        save(priv, string(data, n));
        BIO_free(key);
        EVP_PKEY_free(pk);
    }
    auto pem = read_file(priv);
    auto bio = BIO_new_mem_buf(pem.data(), pem.size());
    auto pk = PEM_read_bio_PrivateKey(bio, nullptr, nullptr, nullptr);
    BIO_free(bio);
    if (!pk)
        throw std::runtime_error("Invalid peer key");
    if (!fs::exists(crt)) {
        auto x = X509_new();
        X509_set_version(x, 2);
        ASN1_INTEGER_set(X509_get_serialNumber(x), 1);
        X509_gmtime_adj(X509_getm_notBefore(x), -60);
        X509_gmtime_adj(X509_getm_notAfter(x), 315360000);
        auto name = X509_get_subject_name(x);
        X509_NAME_add_entry_by_txt(name, "CN", MBSTRING_ASC, (const unsigned char *)"mindcluster",
                                   -1, -1, 0);
        X509_set_issuer_name(x, name);
        X509_set_pubkey(x, pk);
        X509_sign(x, pk, EVP_sha256());
        auto b = BIO_new(BIO_s_mem());
        PEM_write_bio_X509(b, x);
        char *data;
        auto n = BIO_get_mem_data(b, &data);
        save(crt, string(data, n));
        BIO_free(b);
        X509_free(x);
    }
    auto pin = key_pin(pk);
    EVP_PKEY_free(pk);
    return pin;
}
string key_pin(EVP_PKEY *pk) {
    unsigned char *der = nullptr;
    int size = i2d_PUBKEY(pk, &der);
    if (size <= 0)
        throw std::runtime_error("Invalid public key");
    unsigned char h[32], b64[45];
    EVP_Digest(der, size, h, nullptr, EVP_sha256(), nullptr);
    OPENSSL_free(der);
    EVP_EncodeBlock(b64, h, 32);
    return "sha256//" + string((char *)b64);
}
string machine_name(const J &value) {
    if (!value.is_string())
        return "";
    auto &name = value.get_ref<const string &>();
    bool valid = !name.empty() && name.size() <= 63 &&
                 std::all_of(name.begin(), name.end(), [](unsigned char c) {
                     return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                            (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.';
                 });
    return valid ? name : "";
}
static string host_name() {
    char buffer[256] = {};
    if (gethostname(buffer, sizeof(buffer) - 1) != 0)
        return "";
    string name = buffer;
    // Only the first label tells a cluster's machines apart.
    return machine_name(name.substr(0, name.find('.')));
}
Config::Config(fs::path root, J opt) : dir(fs::absolute(root)), options(std::move(opt)) {
    fs::create_directories(dir);
    admin = secret(dir / "admin.key");
    application = sha(secret(dir / "app.key"));
    peer_secret = secret(dir / "peer.key");
    pin = identity(dir);
    id = sha(pin).substr(0, 24);
    port = options.value("port", 9091);
    peer_port = options.value("peer_port", port + 1);
    require(port > 0 && port < 65536 && peer_port > 0 && peer_port < 65536 && peer_port != port,
            "Invalid listener ports");
    advertise = options.value("advertise", "https://127.0.0.1:" + std::to_string(peer_port));
    name = options.contains("name") ? machine_name(options["name"]) : host_name();
    require(!options.contains("name") || !name.empty(),
            "name can have up to 63 letters, digits, dots, hyphens and underscores");
    if (auto address = options.value("api_address", J()); address.is_string())
        api_address = address;
    response_timeout = options.value("inference_timeout_ms", 600000L);
    idle_timeout = options.value("stream_idle_timeout_ms", 120000L);
    require(response_timeout > 0 && idle_timeout > 0, "Invalid inference timeouts");
    auto threads = options.value("request_threads", J(1024));
    require(threads.is_number_integer() && threads.get<int64_t>() >= 4 &&
                threads.get<int64_t>() <= 16384,
            "request_threads must be an integer from 4 through 16384");
    request_threads = threads.get<int>();
    save(dir / "endpoint", "http://127.0.0.1:" + std::to_string(port));
}
J Config::descriptor() const {
    return {{"id", id}, {"url", advertise}, {"pin", pin}};
}
struct Buffer {
    string buf;
    Sink lines;
    long status = 0;
    std::exception_ptr error;
    WireSink wire;
    Headers headers;
    bool capture_headers = false, capture_mcp = false;
    static size_t header(char *p, size_t s, size_t n, void *ptr) noexcept {
        auto &b = *static_cast<Buffer *>(ptr);
        try {
            std::string_view v(p, s * n);
            if (v.starts_with("HTTP/")) {
                b.headers.clear();
                if (auto i = v.find(' '); i != v.npos)
                    b.status = std::atoi(string(v.substr(i + 1, 3)).c_str());
            } else if (auto i = v.find(':'); i != v.npos && b.capture_headers) {
                string name(v.substr(0, i));
                std::transform(name.begin(), name.end(), name.begin(),
                               [](unsigned char ch) { return std::tolower(ch); });
                if (name == "content-type" || name == "content-disposition" ||
                    name == "content-range" || name == "accept-ranges" || name == "retry-after" ||
                    (b.capture_mcp && name == "mcp-session-id")) {
                    auto value = v.substr(i + 1);
                    auto first = value.find_first_not_of(" \t\r\n");
                    auto last = value.find_last_not_of(" \t\r\n");
                    if (first != value.npos &&
                        value.substr(first, last - first + 1).find_first_of("\r\n") == value.npos)
                        b.headers[name] = value.substr(first, last - first + 1);
                }
            }
            return s * n;
        } catch (...) {
            b.error = std::current_exception();
            return 0;
        }
    }
    static size_t write(char *p, size_t s, size_t n, void *ptr) noexcept {
        auto &b = *(Buffer *)ptr;
        try {
            if (b.wire && b.status >= 200 && b.status < 300) {
                b.wire(int(b.status), b.headers, std::string_view(p, s * n));
                return s * n;
            }
            b.buf.append(p, s * n);
            if (b.buf.size() > 64 * 1024 * 1024)
                return 0;
            if (b.lines && b.status == 200) {
                size_t pos;
                while ((pos = b.buf.find('\n')) != string::npos) {
                    auto l = b.buf.substr(0, pos);
                    b.buf.erase(0, pos + 1);
                    if (l.starts_with("data:"))
                        b.lines(l.substr(5));
                }
            }
            return s * n;
        } catch (...) {
            b.error = std::current_exception();
            return 0;
        }
    }
};
// Enforces Client::timeout until the final response status arrives, then Client::idle.
struct Watch {
    const Buffer &buffer;
    long timeout, idle;
    std::chrono::steady_clock::time_point start = std::chrono::steady_clock::now(), last = start;
    curl_off_t moved = 0;
    bool started = false;
    const char *expired = nullptr;
    static int check(void *p, curl_off_t, curl_off_t down, curl_off_t, curl_off_t up) noexcept {
        auto &w = *static_cast<Watch *>(p);
        auto t = std::chrono::steady_clock::now();
        auto since = [&](auto from) {
            return std::chrono::duration_cast<std::chrono::milliseconds>(t - from).count();
        };
        if (down + up != w.moved) {
            w.moved = down + up;
            w.last = t;
        }
        if (w.buffer.status < 200) {
            if (w.timeout > 0 && since(w.start) > w.timeout)
                w.expired = "Upstream did not respond in time";
        } else {
            if (!w.started) {
                w.started = true;
                w.last = t;
            }
            if (since(w.last) > w.idle)
                w.expired = "Upstream stopped sending data";
        }
        return w.expired ? 1 : 0;
    }
};
// Keeps the connection a request used open for the next request to the same server, so
// peers don't repeat a TLS handshake for every call. Each curl handle serves one request
// at a time and keeps at most one connection, so no connection is used by two threads at
// once. Requests that differ in server, pin or client certificate never share a handle.
class Handles {
    using Clock = std::chrono::steady_clock;
    // Servers close connections that sit idle, MindCluster after 30 s. A connection
    // idle longer than this is closed instead of reused.
    static constexpr auto fresh = 20s;
    // Idle connections kept per server. A burst beyond this opens more, closed after use.
    static constexpr size_t spare = 8;
    struct Idle {
        CURL *handle;
        Clock::time_point since;
    };
    std::mutex mu;
    std::map<string, std::vector<Idle>> idle;
    // Takes out the handles idle too long. The caller closes them after unlocking.
    std::vector<CURL *> expired() {
        std::vector<CURL *> out;
        auto oldest = Clock::now() - fresh;
        for (auto it = idle.begin(); it != idle.end();) {
            auto &list = it->second;
            auto keep = std::find_if(list.begin(), list.end(),
                                     [&](const Idle &i) { return i.since > oldest; });
            for (auto i = list.begin(); i != keep; ++i)
                out.push_back(i->handle);
            list.erase(list.begin(), keep);
            it = list.empty() ? idle.erase(it) : std::next(it);
        }
        return out;
    }
    static void close(const std::vector<CURL *> &handles) {
        for (auto h : handles)
            curl_easy_cleanup(h);
    }

  public:
    static constexpr long seconds = std::chrono::seconds(fresh).count();
    CURL *take(const string &key) {
        CURL *h = nullptr;
        std::vector<CURL *> old;
        {
            std::lock_guard l(mu);
            old = expired();
            if (auto it = idle.find(key); it != idle.end()) {
                h = it->second.back().handle;
                it->second.pop_back();
                if (it->second.empty())
                    idle.erase(it);
            }
        }
        close(old);
        return h ? h : curl_easy_init();
    }
    void give(const string &key, CURL *h) {
        // Clears every option, which can point at the finished request's data, but keeps
        // the open connection.
        curl_easy_reset(h);
        std::vector<CURL *> old;
        {
            std::lock_guard l(mu);
            old = expired();
            if (auto &list = idle[key]; list.size() < spare)
                list.push_back({std::exchange(h, nullptr), Clock::now()});
        }
        if (h)
            old.push_back(h);
        close(old);
    }
};
static void request(const Client &client, const string &method, const string &path,
                    const string *payload, const string &content_type, Buffer &b) {
    const auto &[url, token, pin, timeout, headers, idle, identity] = client;
    static const int init = curl_global_init(CURL_GLOBAL_DEFAULT);
    (void)init;
    // Never destroyed, so a thread still finishing a request at exit can return its handle.
    static auto &handles = *new Handles;
    auto server = url + '\n' + pin + '\n' + identity;
    // Only a handle whose request finished goes back. One that failed may hold a broken
    // connection, and curl closes the connection of an aborted transfer anyway.
    struct Lease {
        Handles &handles;
        const string &server;
        CURL *handle;
        bool finished = false;
        ~Lease() {
            if (!handle)
                return;
            if (finished)
                handles.give(server, handle);
            else
                curl_easy_cleanup(handle);
        }
    } lease{handles, server, handles.take(server)};
    auto c = lease.handle;
    if (!c)
        throw Error(503, "http_error", "HTTP unavailable");
    auto target = url + path;
    curl_easy_setopt(c, CURLOPT_URL, target.c_str());
    curl_easy_setopt(c, CURLOPT_MAXCONNECTS, 1L);
    curl_easy_setopt(c, CURLOPT_MAXAGE_CONN, Handles::seconds);
    curl_easy_setopt(c, CURLOPT_CUSTOMREQUEST, method.c_str());
    Watch watch{b, timeout, idle};
    if (idle > 0) {
        curl_easy_setopt(c, CURLOPT_NOPROGRESS, 0L);
        curl_easy_setopt(c, CURLOPT_XFERINFOFUNCTION, Watch::check);
        curl_easy_setopt(c, CURLOPT_XFERINFODATA, &watch);
    } else
        curl_easy_setopt(c, CURLOPT_TIMEOUT_MS, timeout);
    curl_easy_setopt(c, CURLOPT_CONNECTTIMEOUT_MS, 2000L);
    curl_easy_setopt(c, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(c, CURLOPT_NOPROXY, "*");
    if (!pin.empty()) {
        require(url.starts_with("https://") && pin.starts_with("sha256//"), "Invalid peer pin");
        curl_easy_setopt(c, CURLOPT_SSL_VERIFYPEER, 0L);
        curl_easy_setopt(c, CURLOPT_SSL_VERIFYHOST, 0L);
        curl_easy_setopt(c, CURLOPT_PINNEDPUBLICKEY, pin.c_str());
        // A kept handle remembers TLS sessions, but peers, including older versions,
        // refuse to resume one: they ask for a certificate and set no session context.
        curl_easy_setopt(c, CURLOPT_SSL_SESSIONID_CACHE, 0L);
    }
    string cert, key;
    if (!pin.empty() && !identity.empty()) {
        // Peers recognise each other by certificate, so a removed peer can be refused.
        cert = identity + "/cert.pem";
        key = identity + "/key.pem";
        curl_easy_setopt(c, CURLOPT_SSLCERT, cert.c_str());
        curl_easy_setopt(c, CURLOPT_SSLKEY, key.c_str());
    }
    if (payload) {
        curl_easy_setopt(c, CURLOPT_POSTFIELDS, payload->data());
        curl_easy_setopt(c, CURLOPT_POSTFIELDSIZE, (long)payload->size());
    }
    curl_slist *list = nullptr;
    if (!content_type.empty())
        list = curl_slist_append(list, ("Content-Type: " + content_type).c_str());
    if (!token.empty())
        list = curl_slist_append(list, ("Authorization: Bearer " + token).c_str());
    for (auto &[k, v] : headers) {
        require(v.find_first_of("\r\n") == string::npos, "Invalid header");
        list = curl_slist_append(list, (k + ": " + v).c_str());
    }
    curl_easy_setopt(c, CURLOPT_HTTPHEADER, list);
    curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, Buffer::write);
    curl_easy_setopt(c, CURLOPT_WRITEDATA, &b);
    curl_easy_setopt(c, CURLOPT_HEADERFUNCTION, Buffer::header);
    curl_easy_setopt(c, CURLOPT_HEADERDATA, &b);
    auto result = curl_easy_perform(c);
    curl_slist_free_all(list);
    lease.finished = result == CURLE_OK && !b.error;
    if (b.error)
        std::rethrow_exception(b.error);
    if (result == CURLE_ABORTED_BY_CALLBACK && watch.expired)
        throw Error(502, "upstream_timeout", watch.expired);
    if (result != CURLE_OK)
        throw Error(502, "upstream_error", curl_easy_strerror(result));
}
Reply Client::send(const string &method, const string &path, const J &body,
                   const Sink &lines) const {
    string payload = body.dump();
    Buffer b{};
    b.lines = lines;
    request(*this, method, path, body.is_null() ? nullptr : &payload, "application/json", b);
    auto j = J::parse(b.buf, nullptr, false);
    if (j.is_discarded())
        j = J::object();
    return Reply((int)b.status, j);
}
WireReply Client::forward(const string &method, const string &path, const string &body,
                          const string &content_type, const WireSink &stream) const {
    require(content_type.find_first_of("\r\n") == string::npos, "Invalid content type");
    Buffer b{};
    b.capture_headers = true;
    b.capture_mcp =
        headers.contains("Accept") && headers.at("Accept") == "application/json, text/event-stream";
    b.wire = stream;
    request(*this, method, path, body.empty() ? nullptr : &body, content_type, b);
    return {int(b.status), std::move(b.headers), std::move(b.buf)};
}
J Client::call(const string &path, const J &body, const Sink &lines) const {
    auto r = send("POST", path, body, lines);
    if (r.status >= 400) {
        auto err = r.body.value("error", J::object());
        if (!err.is_object())
            err = J::object();
        throw Error(r.status,
                    err["code"].is_string() ? err["code"].get<string>() : "upstream_error",
                    err.value("message", "Request failed"));
    }
    return r.body;
}
} // namespace mc
