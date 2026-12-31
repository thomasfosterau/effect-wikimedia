import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Predicate from "effect/Predicate";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { lenientArray } from "../core/index.ts";

const opt = Option.fromUndefinedOr;
const optString = Schema.optional(Schema.String);
const optNumber = Schema.optional(Schema.Finite);
const optBoolean = Schema.optional(Schema.Boolean);
const instant = (raw?: string) => Option.flatMap(opt(raw), (text) => DateTime.make(text));
const present = <A>(rows?: ReadonlyArray<A>) => Array.filter(rows ?? [], Predicate.isNotUndefined);

const IdentifierWire = Schema.Struct({ identifier: optString });
const NamespaceWire = Schema.Struct({ identifier: optNumber });
const SizeWire = Schema.Struct({ value: optNumber, unit_text: optString });
const NamedWire = Schema.Struct({ name: Schema.String, url: optString });
const NamedList = lenientArray(NamedWire);
const LicenseWire = Schema.Struct({ identifier: optString, name: optString, url: optString });

const ProjectWire = Schema.Struct({
  identifier: Schema.String,
  code: optString,
  name: optString,
  url: optString,
  in_language: Schema.optional(IdentifierWire),
});

const EditorWire = Schema.Struct({
  identifier: optNumber,
  name: optString,
  is_anonymous: optBoolean,
  is_bot: optBoolean,
  groups: Schema.optional(lenientArray(Schema.String)),
  edit_count: optNumber,
});

const VersionWire = Schema.Struct({
  identifier: Schema.Finite,
  comment: optString,
  editor: Schema.optional(EditorWire),
  is_minor_edit: optBoolean,
  is_breaking_news: optBoolean,
  tags: Schema.optional(lenientArray(Schema.String)),
  number_of_characters: optNumber,
});

const ImageWire = Schema.Struct({
  content_url: Schema.String,
  name: optString,
  width: optNumber,
  height: optNumber,
  caption: optString,
  alternative_text: optString,
});

const EventWire = Schema.Struct({
  identifier: Schema.String,
  type: Schema.String,
  date_created: optString,
});

/** One article as Enterprise sends it: every field is optional, since `fields` can leave any out. */
const ArticleWire = Schema.Struct({
  identifier: optNumber,
  name: optString,
  url: optString,
  abstract: optString,
  date_created: optString,
  date_modified: optString,
  namespace: Schema.optional(NamespaceWire),
  in_language: Schema.optional(IdentifierWire),
  is_part_of: Schema.optional(IdentifierWire),
  main_entity: Schema.optional(IdentifierWire),
  additional_entities: Schema.optional(lenientArray(IdentifierWire)),
  version: Schema.optional(VersionWire),
  article_body: Schema.optional(Schema.Struct({ html: optString, wikitext: optString })),
  license: Schema.optional(lenientArray(LicenseWire)),
  categories: Schema.optional(NamedList),
  templates: Schema.optional(NamedList),
  redirects: Schema.optional(NamedList),
  image: Schema.optional(ImageWire),
  event: Schema.optional(EventWire),
});

export const ProjectsWire = lenientArray(ProjectWire);
export { ArticleWire, ChunkWire, ProjectWire, SnapshotWire };

const SnapshotFields = {
  identifier: Schema.String,
  version: optString,
  date_modified: optString,
  in_language: Schema.optional(IdentifierWire),
  is_part_of: Schema.optional(IdentifierWire),
  namespace: Schema.optional(NamespaceWire),
  size: Schema.optional(SizeWire),
};

const SnapshotWire = Schema.Struct({
  ...SnapshotFields,
  chunks: Schema.optional(lenientArray(Schema.String)),
  record_count: optNumber,
});

const ChunkWire = Schema.Struct(SnapshotFields);

/** A page Enterprise links to by name: a category, template or redirect. */
export interface NamedPage {
  /** The page's name, such as `Category:Rodents`. */
  readonly name: string;
  /** Its URL. */
  readonly url: Option.Option<string>;
}

/** A licence the article's content is under. */
export interface License {
  /** Its identifier, such as `CC-BY-SA-4.0`. */
  readonly identifier: Option.Option<string>;
  /** Its name. */
  readonly name: Option.Option<string>;
  /** The URL of its text. */
  readonly url: Option.Option<string>;
}

/** Who made a revision. */
export interface Editor {
  /** The account's MediaWiki id; `None` for an anonymous editor. */
  readonly identifier: Option.Option<number>;
  /** The username, or for an anonymous editor its temporary name or IP address. */
  readonly name: Option.Option<string>;
  /** Whether the editor is anonymous. */
  readonly isAnonymous: boolean;
  /** Whether the editor is a bot. */
  readonly isBot: boolean;
  /** The editor's groups, such as `autoconfirmed`. */
  readonly groups: ReadonlyArray<string>;
  /** How many edits the editor has made. */
  readonly editCount: Option.Option<number>;
}

/** The revision an article is at. */
export interface Revision {
  /** The revision id. */
  readonly identifier: number;
  /** The edit summary. */
  readonly comment: Option.Option<string>;
  /** Who made it. */
  readonly editor: Option.Option<Editor>;
  /** Whether it was marked minor. */
  readonly isMinorEdit: boolean;
  /** Whether Enterprise counts it as breaking news. */
  readonly isBreakingNews: boolean;
  /** Its change tags. */
  readonly tags: ReadonlyArray<string>;
  /** The length of its wikitext in characters. */
  readonly numberOfCharacters: Option.Option<number>;
}

/** An article's main image. */
export interface Image {
  /** The image file's URL. */
  readonly contentUrl: string;
  /** Its filename. */
  readonly name: Option.Option<string>;
  /** Its width in pixels. */
  readonly width: Option.Option<number>;
  /** Its height in pixels. */
  readonly height: Option.Option<number>;
  /** Its caption. */
  readonly caption: Option.Option<string>;
  /** Its alternative text. */
  readonly alternativeText: Option.Option<string>;
}

/** The change that produced this copy of an article. */
export interface ArticleEvent {
  /** The event's UUID. */
  readonly identifier: string;
  /** `update`, `delete` or `visibility-change`. */
  readonly type: string;
  /** When it entered Enterprise's pipeline. */
  readonly dateCreated: Option.Option<DateTime.Utc>;
}

/**
 * One article from On-demand or a snapshot. Fields a `fields` selection
 * leaves out are `None`, or empty arrays.
 */
export interface Article {
  /** The MediaWiki page id. */
  readonly identifier: Option.Option<number>;
  /** The page title, with spaces. */
  readonly name: Option.Option<string>;
  /** The page's URL. */
  readonly url: Option.Option<string>;
  /** A short plain-text summary. */
  readonly abstract: Option.Option<string>;
  /** When the page was created. */
  readonly dateCreated: Option.Option<DateTime.Utc>;
  /** When it was last edited. */
  readonly dateModified: Option.Option<DateTime.Utc>;
  /** Its namespace number. */
  readonly namespace: Option.Option<number>;
  /** Its language code, such as `en`. */
  readonly language: Option.Option<string>;
  /** The project it is on, such as `enwiki`. */
  readonly project: Option.Option<string>;
  /** The Wikidata item it is linked to, such as `Q42`. */
  readonly mainEntity: Option.Option<string>;
  /** Other Wikidata entities the page uses. */
  readonly additionalEntities: ReadonlyArray<string>;
  /** The revision it is at. */
  readonly version: Option.Option<Revision>;
  /** The rendered HTML (Parsoid). */
  readonly html: Option.Option<string>;
  /** The wikitext. */
  readonly wikitext: Option.Option<string>;
  /** The licences its content is under. */
  readonly licenses: ReadonlyArray<License>;
  /** Its categories. */
  readonly categories: ReadonlyArray<NamedPage>;
  /** The templates it uses. */
  readonly templates: ReadonlyArray<NamedPage>;
  /** The pages that redirect to it. */
  readonly redirects: ReadonlyArray<NamedPage>;
  /** Its main image. */
  readonly image: Option.Option<Image>;
  /** The change that produced this copy. */
  readonly event: Option.Option<ArticleEvent>;
}

const named = (rows?: typeof NamedList.Type) =>
  Array.map(present(rows), (row): NamedPage => ({ name: row.name, url: opt(row.url) }));

/** An article from its wire form. */
export const toArticle = (wire: typeof ArticleWire.Type): Article => ({
  identifier: opt(wire.identifier),
  name: Option.map(opt(wire.name), (name) => name.replaceAll("_", " ")),
  url: opt(wire.url),
  abstract: opt(wire.abstract),
  dateCreated: instant(wire.date_created),
  dateModified: instant(wire.date_modified),
  namespace: opt(wire.namespace?.identifier),
  language: opt(wire.in_language?.identifier),
  project: opt(wire.is_part_of?.identifier),
  mainEntity: opt(wire.main_entity?.identifier),
  additionalEntities: Array.flatMap(present(wire.additional_entities), (entity) =>
    Option.toArray(opt(entity.identifier)),
  ),
  version: Option.map(opt(wire.version), (version): Revision => ({
    identifier: version.identifier,
    comment: opt(version.comment),
    editor: Option.map(opt(version.editor), (editor): Editor => ({
      identifier: opt(editor.identifier),
      name: opt(editor.name),
      isAnonymous: editor.is_anonymous ?? false,
      isBot: editor.is_bot ?? false,
      groups: present(editor.groups),
      editCount: opt(editor.edit_count),
    })),
    isMinorEdit: version.is_minor_edit ?? false,
    isBreakingNews: version.is_breaking_news ?? false,
    tags: present(version.tags),
    numberOfCharacters: opt(version.number_of_characters),
  })),
  html: opt(wire.article_body?.html),
  wikitext: opt(wire.article_body?.wikitext),
  licenses: Array.map(present(wire.license), (license): License => ({
    identifier: opt(license.identifier),
    name: opt(license.name),
    url: opt(license.url),
  })),
  categories: named(wire.categories),
  templates: named(wire.templates),
  redirects: named(wire.redirects),
  image: Option.map(opt(wire.image), (image): Image => ({
    contentUrl: image.content_url,
    name: opt(image.name),
    width: opt(image.width),
    height: opt(image.height),
    caption: opt(image.caption),
    alternativeText: opt(image.alternative_text),
  })),
  event: Option.map(opt(wire.event), (event): ArticleEvent => ({
    identifier: event.identifier,
    type: event.type,
    dateCreated: instant(event.date_created),
  })),
});

/** A Wikimedia project Enterprise serves. */
export interface Project {
  /** Its identifier, such as `enwiki`. */
  readonly identifier: string;
  /** Its kind, such as `wiki` for Wikipedia. */
  readonly code: Option.Option<string>;
  /** Its name, such as `Wikipedia`. */
  readonly name: Option.Option<string>;
  /** Its URL. */
  readonly url: Option.Option<string>;
  /** Its language code. */
  readonly language: Option.Option<string>;
}

/** A project from its wire form. */
export const toProject = (wire: typeof ProjectWire.Type): Project => ({
  identifier: wire.identifier,
  code: opt(wire.code),
  name: opt(wire.name),
  url: opt(wire.url),
  language: opt(wire.in_language?.identifier),
});

/** One downloadable file: a whole snapshot or one of its chunks. */
export interface SnapshotFile {
  /** Its identifier, such as `enwiki_namespace_0`. */
  readonly identifier: string;
  /** A hash of its contents, which changes when they do. */
  readonly version: Option.Option<string>;
  /** When it was last rebuilt. */
  readonly dateModified: Option.Option<DateTime.Utc>;
  /** The project it holds, such as `enwiki`. */
  readonly project: Option.Option<string>;
  /** The project's language code. */
  readonly language: Option.Option<string>;
  /** The namespace it holds. */
  readonly namespace: Option.Option<number>;
  /** Its compressed size in megabytes (millions of bytes). */
  readonly sizeMegabytes: Option.Option<number>;
}

/** A project snapshot: every page of one namespace, as one file or as chunks. */
export interface Snapshot extends SnapshotFile {
  /** The identifiers of its chunks, for `downloadChunk`. */
  readonly chunks: ReadonlyArray<string>;
  /** How many articles it holds. */
  readonly recordCount: Option.Option<number>;
}

/** A snapshot file from its wire form. */
export const toSnapshotFile = (wire: typeof ChunkWire.Type): SnapshotFile => ({
  identifier: wire.identifier,
  version: opt(wire.version),
  dateModified: instant(wire.date_modified),
  project: opt(wire.is_part_of?.identifier),
  language: opt(wire.in_language?.identifier),
  namespace: opt(wire.namespace?.identifier),
  sizeMegabytes: opt(wire.size?.value),
});

/** A snapshot from its wire form. */
export const toSnapshot = (wire: typeof SnapshotWire.Type): Snapshot => ({
  ...toSnapshotFile(wire),
  chunks: present(wire.chunks),
  recordCount: opt(wire.record_count),
});
