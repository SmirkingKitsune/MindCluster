#include "mc/attachments.hpp"
#include "mc/cluster.hpp"
#include <algorithm>
#include <iostream>
#include <openssl/evp.h>

namespace mc {
namespace {
bool digest(std::string_view name) {
    return name.size() == 64 && name.find_first_not_of("0123456789abcdef") == name.npos;
}
// Runs `visit` on every image part, newest message first.
template <class Items, class Visit> void each_image(Items &items, Visit visit) {
    for (size_t i = items.size(); i-- > 0;) {
        if (!items[i].is_object() || !items[i].contains("content"))
            continue;
        auto &content = items[i]["content"];
        if (!content.is_array())
            continue;
        for (size_t p = content.size(); p-- > 0;)
            if (content[p].is_object() && content[p].value("type", "") == "input_image")
                visit(content[p]);
    }
}
J note(const string &text) {
    return {{"type", "input_text"}, {"text", text}};
}
} // namespace

string image_type(std::string_view bytes) {
    using namespace std::string_view_literals;
    if (bytes.starts_with("\x89PNG\r\n\x1a\n"sv))
        return "image/png";
    if (bytes.starts_with("\xff\xd8\xff"sv))
        return "image/jpeg";
    if (bytes.starts_with("GIF87a"sv) || bytes.starts_with("GIF89a"sv))
        return "image/gif";
    if (bytes.starts_with("RIFF"sv) && bytes.size() >= 12 && bytes.substr(8, 4) == "WEBP"sv)
        return "image/webp";
    return "";
}
string decode_image(const string &url) {
    const string refusal = "Send images inline, as base64 PNG, JPEG, WebP or GIF data";
    auto comma = url.find(";base64,");
    require(url.starts_with("data:image/") && comma != string::npos && comma < 64, refusal,
            "invalid_image");
    std::string_view text(url);
    text.remove_prefix(comma + 8);
    // Refused by length first, so an oversized image is never decoded.
    require(text.size() / 4 * 3 <= image_bytes + 3, "An image can be at most 20 MB",
            "image_too_large", 413);
    require(!text.empty() && text.size() % 4 == 0, refusal, "invalid_image");
    size_t padding = text.ends_with("==") ? 2 : text.ends_with("=") ? 1 : 0;
    require(
        std::all_of(text.begin(), text.end() - padding,
                    [](unsigned char ch) { return std::isalnum(ch) || ch == '+' || ch == '/'; }),
        refusal, "invalid_image");
    string bytes(text.size() / 4 * 3, '\0');
    int size = EVP_DecodeBlock(reinterpret_cast<unsigned char *>(bytes.data()),
                               reinterpret_cast<const unsigned char *>(text.data()),
                               static_cast<int>(text.size()));
    require(size >= 0, refusal, "invalid_image");
    bytes.resize(size - padding);
    require(bytes.size() <= image_bytes, "An image can be at most 20 MB", "image_too_large", 413);
    // Browsers name a type from the file's extension, which can be wrong. The bytes decide.
    require(!image_type(bytes).empty(), refusal, "invalid_image");
    return bytes;
}
string encode_image(std::string_view bytes) {
    string text((bytes.size() + 2) / 3 * 4 + 1, '\0');
    int size = EVP_EncodeBlock(reinterpret_cast<unsigned char *>(text.data()),
                               reinterpret_cast<const unsigned char *>(bytes.data()),
                               static_cast<int>(bytes.size()));
    text.resize(size);
    return "data:" + image_type(bytes) + ";base64," + text;
}
bool has_images(const J &items) {
    bool found = false;
    if (items.is_array())
        each_image(items, [&](const J &) { found = true; });
    return found;
}

Attachments::Attachments(const Config &c, Cluster &cluster, State &db)
    : c(c), cluster(cluster), db(db), root(c.dir / "attachments") {}
void Attachments::start() {
    copier = std::jthread([this](std::stop_token stop) { run(stop); });
}
void Attachments::stop() {
    copier.request_stop();
    if (copier.joinable())
        copier.join();
}
fs::path Attachments::place(const string &folder, const string &file) const {
    require(digest(folder) && digest(file), "Unknown file", "not_found", 404);
    return root / folder / file;
}
Attachments::Hold::~Hold() {
    if (!owner)
        return;
    std::lock_guard l(owner->mu);
    for (auto &path : paths)
        if (--owner->held[path] == 0)
            owner->held.erase(path);
}
Attachments::Hold Attachments::keep(const string &tenant, J &items) {
    Hold hold;
    hold.owner = this;
    string folder = sha(tenant);
    each_image(items, [&](J &part) {
        if (!part.contains("image_url"))
            return;
        auto bytes = decode_image(part.at("image_url").get_ref<const string &>());
        auto file = sha(bytes);
        auto path = place(folder, file);
        {
            // From here a sweep leaves the file alone, even one an earlier chat wrote.
            std::lock_guard l(mu);
            ++held[path.string()];
            hold.paths.push_back(path.string());
        }
        try {
            if (!fs::exists(path)) {
                fs::create_directories(path.parent_path());
                save(path, bytes);
            }
        } catch (const std::exception &e) {
            std::cerr << "Image not saved: " << e.what() << "\n";
            throw Error(507, "storage_error",
                        "The image couldn't be saved. Check the free disk space.");
        }
        part.erase("image_url");
        part["file_id"] = "file_" + file;
    });
    return hold;
}
void Attachments::expand(const string &tenant, J &items, bool readable) {
    size_t used = 0;
    bool full = false;
    each_image(items, [&](J &part) {
        if (!part.contains("file_id")) {
            // Sent with this request and not stored.
            if (!readable)
                part = note("[An image was here. This model can't read images.]");
            return;
        }
        if (!readable) {
            part = note("[An image was here. This model can't read images.]");
            return;
        }
        if (!full) {
            auto bytes = read(tenant, part.at("file_id"));
            if (!bytes) {
                part = note("[An image was here. It isn't available on this computer.]");
                return;
            }
            full = used + bytes->size() > message_image_bytes;
            if (!full) {
                used += bytes->size();
                part.erase("file_id");
                part["image_url"] = encode_image(*bytes);
                return;
            }
        }
        part = note("[An earlier image was here. It was left out to keep the request small.]");
    });
}
std::optional<string> Attachments::read(const string &tenant, const string &id) {
    require(id.starts_with("file_"), "Unknown file", "not_found", 404);
    string folder = sha(tenant), file = id.substr(5);
    auto path = place(folder, file);
    if (fs::exists(path)) {
        auto bytes = read_file(path);
        // A power cut can leave a renamed file without its contents.
        if (sha(bytes) == file)
            return bytes;
    }
    // Only a file some message here uses is worth asking peers for.
    if (!db.uses_attachment(folder, file) || !fetch(folder, file))
        return std::nullopt;
    return read_file(path);
}
WireReply Attachments::serve(const J &q) {
    auto path = place(q.at("folder"), q.at("file"));
    require(fs::exists(path), "Unknown file", "not_found", 404);
    return {200, {{"content-type", "application/octet-stream"}}, read_file(path)};
}
bool Attachments::fetch(const string &folder, const string &file) {
    auto path = place(folder, file);
    const string request = J{{"folder", folder}, {"file", file}}.dump();
    auto peers = cluster.members();
    for (auto &[id, peer] : peers.items()) {
        if (id == c.id || !peer.value("online", false))
            continue;
        try {
            auto remote = cluster.client(id);
            // The copy may take as long as it needs while bytes keep arriving.
            remote.timeout = 5000;
            remote.idle = 5000;
            auto reply = remote.forward("POST", "/attachment", request, "application/json");
            // The name is the hash, so a damaged or altered copy is never kept.
            if (reply.status != 200 || sha(reply.bytes) != file)
                continue;
            fs::create_directories(path.parent_path());
            save(path, reply.bytes);
            return true;
        } catch (const std::exception &) {
        }
    }
    return false;
}
void Attachments::copy_missing(std::stop_token stop) {
    std::map<string, Retry> still;
    for (auto &[folder, file] : db.attachments()) {
        if (stop.stop_requested() || exiting)
            return;
        auto path = place(folder, file);
        if (fs::exists(path))
            continue;
        auto retry = missing.contains(path.string()) ? missing[path.string()] : Retry{};
        if (now() >= retry.at) {
            if (fetch(folder, file))
                continue;
            retry.at = now() + std::min<int64_t>(60000, int64_t(1000) << std::min(retry.tries, 6));
            ++retry.tries;
        }
        still[path.string()] = retry;
    }
    missing = std::move(still);
}
// Removes the files no message uses, and what an interrupted write left.
void Attachments::sweep() {
    std::error_code e;
    if (!fs::exists(root, e))
        return;
    for (auto &folder : fs::directory_iterator(root)) {
        string name = folder.path().filename();
        if (!folder.is_directory(e) || !digest(name))
            continue;
        std::vector<fs::path> files;
        for (auto &entry : fs::directory_iterator(folder.path()))
            files.push_back(entry.path());
        for (auto &path : files) {
            string file = path.filename();
            if (!digest(file)) {
                // The temporary file of a write, which finishes long before this.
                auto age = fs::file_time_type::clock::now() - fs::last_write_time(path, e);
                if (!e && age > 1h)
                    fs::remove(path, e);
                continue;
            }
            // Checked under the lock a request takes before it relies on a file. One that
            // let go has stored its message by then, so its use is already recorded.
            std::lock_guard l(mu);
            if (!held.contains(path.string()) && !db.uses_attachment(name, file))
                fs::remove(path, e);
        }
    }
}
void Attachments::run(std::stop_token stop) {
    uint64_t seen = 0;
    auto checked = std::chrono::steady_clock::now() - 1h;
    while (!stop.stop_requested()) {
        try {
            auto changes = db.attachment_changes();
            bool changed = std::exchange(seen, changes) != changes;
            bool due = std::any_of(missing.begin(), missing.end(),
                                   [](const auto &entry) { return now() >= entry.second.at; });
            // Look at everything once a minute too: a file can go missing on its own, and a
            // failed request can leave one that no record ever mentioned.
            bool full = std::chrono::steady_clock::now() - checked >= 60s;
            if (changed || due || full)
                copy_missing(stop);
            if (changed || full) {
                checked = std::chrono::steady_clock::now();
                sweep();
            }
        } catch (const std::exception &e) {
            std::cerr << "Image files: " << e.what() << "\n";
        }
        std::unique_lock l(mu);
        wake.wait_for(l, stop, 500ms, [] { return false; });
    }
}
} // namespace mc
