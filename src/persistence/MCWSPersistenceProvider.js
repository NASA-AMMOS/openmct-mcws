import BaseMCWSPersistenceProvider from './BaseMCWSPersistenceProvider.js';
import mcws from '../services/mcws/mcws.js';
import { createModelFromNamespaceDefinition, interpolateUsername } from './utils.js';

export default class MCWSPersistenceProvider extends BaseMCWSPersistenceProvider {
  /**
   * Check if the identifier is a valid persistence namespace
   *
   * @param {module:openmct.ObjectAPI~Identifier} identifier An object identifier
   * @returns {boolean} true if the identifier is a valid persistence namespace
   */
  appliesTo(identifier) {
    return (
      !this.invalidNamespaceKeys.includes(identifier.namespace) &&
      this.allowedNamespaceKeys.some((key) => identifier.namespace.startsWith(key))
    );
  }

  /**
   * Read an existing object back from persistence.
   * @param module:openmct.ObjectAPI~Identifier identifier An object identifier
   * @param {AbortSignal} abortSignal (optional) signal to abort fetch requests
   * @returns {Promise.<object>} a promise for the stored
   *          object; this will resolve to undefined if no such
   *          object is found.
   */
  async get(identifier, abortSignal) {
    const { key, namespace } = identifier;
    const options = {};

    if (abortSignal) {
      options.signal = abortSignal;
    }

    try {
      const persistenceNamespace = await this.#getNamespace(namespace, options);
      let result = await persistenceNamespace.opaqueFile(key).read();

      result = await this.#fromPersistableModel(result, identifier);

      return result;
    } catch (error) {
      console.warn('MCWSPersistenceProvider:get', error);

      // it's a network error, we don't want to create a new object
      if (error.status !== 404) {
        const userFolder = namespace.split(':')[0].split('-').pop();
        this.openmct.notifications.error(
          `Unable to open ${userFolder} folder. Close and open the folder to try again. If issue persists, check network connection and try again.`
        );

        return {
          identifier,
          type: 'unknown',
          name: 'Error: ' + this.openmct.objects.makeKeyString(identifier),
          networkError: true
        };
      }

      // The current user's folder is virtual until first write; represent
      // it without persisting anything.
      const ownFolderModel = await this.#getOwnFolderModel(identifier);

      if (ownFolderModel) {
        return ownFolderModel;
      }

      return;
    }
  }

  /**
   * Create a new object in the specified persistence space.
   * @param {module:openmct.DomainObject} domainObject the domain object to
   *        save
   * @returns {Promise.<boolean>} a promise for an indication
   *          of the success (true) or failure (false) of this
   *          operation
   */
  async create(domainObject) {
    const { key, namespace } = domainObject.identifier;
    await this.#materializeOwnFolder(namespace);
    const persistenceNamespace = await this.#getNamespace(namespace);
    const model = this.#toPersistableModel(domainObject);

    try {
      await persistenceNamespace.opaqueFile(key).create(model);

      return true;
    } catch (error) {
      console.warn('MCWSPersistenceProvider:create', error);

      return false;
    }
  }

  /**
   * Update an existing object in the specified persistence space.
   * @param {module:openmct.DomainObject} domainObject the domain object to
   *        update
   * @returns {Promise.<boolean>} a promise for an indication
   *          of the success (true) or failure (false) of this
   *          operation
   */
  async update(domainObject) {
    const { key, namespace } = domainObject.identifier;
    const persistenceNamespace = await this.#getNamespace(namespace);
    const model = this.#toPersistableModel(domainObject);

    try {
      const result = await persistenceNamespace.opaqueFile(key).replace(model);

      return result;
    } catch (error) {
      console.warn('MCWSPersistenceProvider:update', error);

      return false;
    }
  }

  /**
   * Converts a domain object to a persistable model by removing the identifier.
   * @private
   * @param {module:openmct.DomainObject} domainObject - The domain object to convert.
   * @returns {Object} The persistable model.
   */
  #toPersistableModel(domainObject) {
    //First make a copy so we are not mutating the provided model.
    const persistableModel = JSON.parse(JSON.stringify(domainObject));
    delete persistableModel.identifier;

    return persistableModel;
  }

  /**
   * Converts a persisted result back into a domain object.
   * @private
   * @param {Object} result - The result from persistence.
   * @param {module:openmct.ObjectAPI~Identifier} identifier - The identifier for the domain object.
   * @returns {Promise<module:openmct.DomainObject>} A promise that resolves to the domain object.
   */
  async #fromPersistableModel(result, identifier) {
    let domainObject = await result.json();

    domainObject.identifier = identifier;

    return domainObject;
  }

  /**
   * Retrieves the MCWS namespace for a given persistence space.
   * @private
   * @param {string} persistenceSpace - The key of the persistence space.
   * @param {Object} [options] - Additional options for the namespace.
   * @returns {Promise<Object>} A promise that resolves to the MCWS namespace.
   */
  async #getNamespace(persistenceSpace, options) {
    let persistenceNamespaces = await this.getPersistenceNamespaces();
    let persistenceNamespace = persistenceNamespaces.find((namespace) => {
      return namespace.key === persistenceSpace;
    });

    if (persistenceNamespace === undefined) {
      // The namespace may have been created by another user's session after
      // our cache was populated; refresh once before giving up.
      delete this.persistenceNamespaces;
      persistenceNamespaces = await this.getPersistenceNamespaces();
      persistenceNamespace = persistenceNamespaces.find((namespace) => {
        return namespace.key === persistenceSpace;
      });
    }

    return mcws.namespace(persistenceNamespace.url, options);
  }

  /**
   * Resolve the namespace definition for the current user's folder,
   * whether or not it has been created in MCWS yet.
   * @private
   * @returns {Promise<{definition: Object, userId: string}|undefined>}
   */
  async #getCurrentUserFolder() {
    const containerDefinition = this.roots.find((root) => root.containsNamespaces);

    if (!containerDefinition) {
      return;
    }

    const user = await this.openmct.user.getCurrentUser();
    const template = structuredClone(containerDefinition.childTemplate);
    template.location = containerDefinition.id;

    return {
      definition: interpolateUsername(template, user.id, user.name),
      userId: user.id
    };
  }

  /**
   * Build the in-memory representation of the current user's folder if
   * the identifier refers to it; the model is deliberately left
   * unpersisted so that saving it routes through create().
   * @private
   * @param {module:openmct.ObjectAPI~Identifier} identifier
   * @returns {Promise<Object|undefined>} the folder model, or undefined
   *          if the identifier is not the current user's folder root
   */
  async #getOwnFolderModel(identifier) {
    if (identifier.key !== 'root') {
      return;
    }

    const currentUserFolder = await this.#getCurrentUserFolder();

    if (!currentUserFolder || currentUserFolder.definition.key !== identifier.namespace) {
      return;
    }

    return createModelFromNamespaceDefinition(
      currentUserFolder.userId,
      currentUserFolder.definition
    );
  }

  /**
   * Create the current user's namespace in MCWS on first write into it,
   * if it does not exist yet. Only the namespace is created here, never
   * the root folder file: when the object being created is a child, the
   * folder file is written afterwards by the save of the parent, with
   * its real composition, and pre-writing an empty root would collide
   * with that create (409 on MCWS). When the object being created is
   * the folder root itself, the caller's create writes the folder file.
   * @private
   * @param {string} namespaceKey the namespace of the object being created
   */
  async #materializeOwnFolder(namespaceKey) {
    const currentUserFolder = await this.#getCurrentUserFolder();

    if (!currentUserFolder || currentUserFolder.definition.key !== namespaceKey) {
      return;
    }

    const namespace = mcws.namespace(currentUserFolder.definition.url);

    try {
      await namespace.read();
    } catch (readError) {
      if (readError.status !== 404) {
        throw readError;
      }

      try {
        await namespace.create();
      } catch (createError) {
        // Another concurrent create (e.g. two objects created in the same
        // brand-new folder at once) may have won the race and created the
        // namespace first; that's fine, the namespace exists either way.
        if (createError.status !== 409) {
          throw createError;
        }
      }
    }
  }
}
