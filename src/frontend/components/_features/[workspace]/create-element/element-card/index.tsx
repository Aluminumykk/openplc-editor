/* eslint-disable @typescript-eslint/no-misused-promises */
import * as Popover from '@radix-ui/react-popover'
import { Dispatch, ReactNode, SetStateAction, useState } from 'react'
import { Controller, SubmitHandler, useForm } from 'react-hook-form'

import { isLibraryProject } from '../../../../../../middleware/shared/ports/types'
import { canHostModbusMaster } from '../../../../../../middleware/shared/utils/modbus-master-profile'
import { resolveModbusServerProfile } from '../../../../../../middleware/shared/utils/modbus-server-profile'
import { resolveTargetCapabilities } from '../../../../../../middleware/shared/utils/target-capabilities'
import { ArrowIcon } from '../../../../../assets/icons/interface/Arrow'
import { DatatypeDerivationSources } from '../../../../../data/sources/data-type'
import { CreatePouSources, PouLanguageSources } from '../../../../../data/sources/POU'
import { useModbusMasterProfile } from '../../../../../hooks/use-modbus-master-profile'
import { i18n } from '../../../../../locales/i18n'
import { useOpenPLCStore } from '../../../../../store'
import { cn } from '../../../../../utils/cn'
import {
  isArduinoTarget as checkIsArduinoTarget,
  isOpenPLCRuntimeV4Target,
  isSimulatorTarget,
} from '../../../../../utils/device'
import { ConvertToLangShortenedFormat } from '../../../../../utils/formatters/POU'
import { InputWithRef } from '../../../../_atoms/input'
import { Select, SelectContent, SelectItem, SelectTrigger } from '../../../../_atoms/select'
import { useToast } from '../../../[app]/toast/use-toast'
import { validatePouOrDataTypeName } from '../hooks/use-name-validation'

type ElementCardProps = {
  target:
    | 'function'
    | 'function-block'
    | 'program'
    | 'data-type'
    | 'global-variable-list'
    | 'server'
    | 'remote-device'
    | 'hmi-screen'
    | 'hmi-widget'
  closeContainer: Dispatch<SetStateAction<boolean>>
}

type CreatePouFormProps = {
  type: 'function' | 'function-block' | 'program'
  name: string
  language: 'il' | 'st' | 'ld' | 'sfc' | 'fbd' | 'python' | 'cpp'
}

type CreateDataTypeFormProps = {
  name: string
  derivation: 'array' | 'enumerated' | 'structure'
}

type CreateGlobalVariableListFormProps = {
  name: string
}

type CreateHmiFormProps = {
  name: string
}

/** 目标类型显示名（key 均指向 workspace:createElement.labels.*）。 */
const TARGET_LABEL_KEYS = {
  function: 'workspace:createElement.labels.function',
  'function-block': 'workspace:createElement.labels.functionBlock',
  program: 'workspace:createElement.labels.program',
  'data-type': 'workspace:createElement.labels.dataType',
  'global-variable-list': 'workspace:createElement.labels.globalVariableList',
  server: 'workspace:createElement.labels.server',
  'remote-device': 'workspace:createElement.labels.remoteDevice',
  'hmi-screen': 'workspace:createElement.labels.hmiScreen',
  'hmi-widget': 'workspace:createElement.labels.hmiWidget',
} as const

type CreateServerFormProps = {
  name: string
  protocol: 'modbus-tcp' | 's7comm' | 'ethernet-ip' | 'opcua'
}

type CreateRemoteDeviceFormProps = {
  name: string
  protocol: 'modbus-tcp' | 'ethernet-ip' | 'ethercat' | 'profinet'
}

const ServerProtocolSources = [
  { value: 'modbus-tcp', label: 'Modbus/TCP', disabled: false },
  { value: 's7comm', label: 'Siemens S7comm', disabled: false },
  { value: 'opcua', label: 'OPC-UA', disabled: false },
  { value: 'ethernet-ip', label: 'EtherNet/IP', disabled: true },
] as const

const RemoteDeviceProtocolSources = [
  { value: 'modbus-tcp', label: 'Modbus', disabled: false },
  { value: 'ethernet-ip', label: 'EtherNet/IP', disabled: true },
  { value: 'ethercat', label: 'EtherCAT', disabled: false },
  { value: 'profinet', label: 'PROFINET', disabled: true },
] as const

{
  /** TODO: Need to be implemented - Sequential Functional Chart and Functional Block Diagram */
}

const getBlockedLanguageStyle = (isBlocked: boolean) =>
  isBlocked ? 'hover:bg-white dark:hover:bg-neutral-950 cursor-not-allowed pointer-events-none opacity-30' : ''

const BlockedLanguagesStyles = {
  'Sequential Functional Chart':
    'hover:bg-white dark:hover:bg-neutral-950 cursor-not-allowed pointer-events-none opacity-30',
  'Functional Block Diagram': '',
  'Ladder Diagram': '',
  'Structured Text': '',
  'Instruction List': '',
  Python: '',
  'C/C++': '',
} as const

const ElementCard = (props: ElementCardProps): ReactNode => {
  const { toast } = useToast()
  const { target, closeContainer } = props
  const {
    control: pouControl,
    register: pouRegister,
    handleSubmit: handleSubmitPou,
    setError: pouSetError,
    formState: { errors: pouErrors },
  } = useForm<CreatePouFormProps>()

  const {
    control: datatypeControl,
    register: datatypeRegister,
    handleSubmit: handleSubmitDatatype,
    setError: datatypeSetError,
    formState: { errors: datatypeErrors },
  } = useForm<CreateDataTypeFormProps>()

  // Pre-filled `GVL` because that is what CODESYS's Add Object offers, and a project
  // converted from one arrives with a list of exactly that name.
  //
  // The string is also a sentinel elsewhere: `utils/opcua/resolve-indices.ts` treats
  // `pouName === 'GVL'` as "the resource's global scope". The two do not meet — the
  // OPC-UA variable tree is built from `configurations.resource.globalVariables`, which
  // a list's members are not part of, and a list reaches the compiler as a struct
  // instance rather than as a scope. Considered and left alone; renaming the sentinel
  // would break saved OPC-UA node indices for no gain.
  const {
    register: globalVariableListRegister,
    handleSubmit: handleSubmitGlobalVariableList,
    setError: globalVariableListSetError,
    formState: { errors: globalVariableListErrors },
  } = useForm<CreateGlobalVariableListFormProps>({ defaultValues: { name: 'GVL' } })

  const {
    control: serverControl,
    register: serverRegister,
    handleSubmit: handleSubmitServer,
    setError: serverSetError,
    formState: { errors: serverErrors },
  } = useForm<CreateServerFormProps>()

  const {
    control: remoteDeviceControl,
    register: remoteDeviceRegister,
    handleSubmit: handleSubmitRemoteDevice,
    setError: remoteDeviceSetError,
    formState: { errors: remoteDeviceErrors },
  } = useForm<CreateRemoteDeviceFormProps>()

  const {
    register: hmiRegister,
    handleSubmit: handleSubmitHmi,
    setError: hmiSetError,
    formState: { errors: hmiErrors },
  } = useForm<CreateHmiFormProps>()

  const {
    pouActions: { create },
    hmiActions: { create: createHmi },
    datatypeActions: { create: createDatatype },
    globalVariableListActions: { create: createGlobalVariableList },
    serverActions: { create: createServer },
    remoteDeviceActions: { create: createRemoteDevice },
    deviceAvailableOptions: { availableBoards },
  } = useOpenPLCStore()
  const deviceBoard = useOpenPLCStore((state) => state.deviceDefinitions.configuration.deviceBoard)
  const isLibrary = useOpenPLCStore((state) => isLibraryProject(state.project.meta))
  const label = i18n.t(
    isLibrary && target === 'hmi-widget' ? 'workspace:createElement.labels.widget' : TARGET_LABEL_KEYS[target],
  )
  const [isOpen, setIsOpen] = useState(false)

  const currentBoardInfo = availableBoards.get(deviceBoard)
  const isArduinoTarget = checkIsArduinoTarget(currentBoardInfo)
  const isSimulator = isSimulatorTarget(currentBoardInfo)
  const isRuntimeV4 = isOpenPLCRuntimeV4Target(deviceBoard, currentBoardInfo)

  // Since 4.3.0 a baremetal board's Modbus is an ordinary `PLCServer`, so the
  // "+" flow asks for a name and a protocol on every target alike. What the
  // profile still decides is whether this target serves Modbus at all.
  const modbusProfile = resolveModbusServerProfile(currentBoardInfo)
  const targetServesModbus = modbusProfile.transports.length > 0

  // Offering a protocol the target cannot serve is the same defect as hiding
  // one it can: an Arduino declares `opcuaServer: false, s7Server: false`, and
  // a server created there would sit in the tree producing nothing. The list
  // stays whole so the user can see the option and why it is out.
  const targetCaps = resolveTargetCapabilities(currentBoardInfo)
  const serverProtocolOptions = ServerProtocolSources.map((protocol) => {
    if (protocol.disabled) return protocol
    const unsupported =
      (protocol.value === 'modbus-tcp' && !targetServesModbus) ||
      (protocol.value === 's7comm' && !targetCaps.s7Server) ||
      (protocol.value === 'opcua' && !targetCaps.opcuaServer)
    return unsupported ? { ...protocol, disabled: true } : protocol
  })

  const masterProfile = useModbusMasterProfile()
  const targetHostsModbusMaster = canHostModbusMaster(masterProfile)
  const targetHostsRemoteDevices = targetHostsModbusMaster || targetCaps.ethercat
  const remoteDeviceProtocolOptions = RemoteDeviceProtocolSources.map((protocol) => {
    if (protocol.disabled) return protocol
    const unsupported =
      (protocol.value === 'modbus-tcp' && !targetHostsModbusMaster) ||
      (protocol.value === 'ethercat' && !targetCaps.ethercat)
    return unsupported ? { ...protocol, disabled: true } : protocol
  })

  const handleCreatePou: SubmitHandler<CreatePouFormProps> = (data) => {
    const pouWasCreated = create(data)
    if (!pouWasCreated.ok) {
      pouSetError('name', {
        type: 'already-exists',
        message: pouWasCreated.message,
      })
      toast({
        title: i18n.t('workspace:createElement.toastInvalidPou'),
        description: pouWasCreated.message ?? i18n.t('workspace:createElement.toastInvalidPouDesc'),
        variant: 'fail',
      })
      return
    }
    toast({
      title: i18n.t('workspace:createElement.toastPouCreated'),
      description: i18n.t('workspace:createElement.toastPouCreatedDesc'),
      variant: 'default',
    })
    closeContainer((prev) => !prev)
    setIsOpen(false)
  }

  const handleCreateGlobalVariableList: SubmitHandler<CreateGlobalVariableListFormProps> = (data) => {
    const created = createGlobalVariableList(data.name)
    if (!created.ok) {
      // Carry the reason through. A list occupies two symbols in one namespace —
      // its own name and `<name>_TYPE` — so the refusal is often about a POU or a
      // data type, and the generic "already exists" would send the user looking
      // for a list that isn't there.
      globalVariableListSetError('name', { type: 'already-exists', message: created.message })
      toast({
        title: i18n.t('workspace:createElement.toastInvalidGvl'),
        description: created.message ?? i18n.t('workspace:createElement.toastInvalidGvlDesc'),
        variant: 'fail',
      })
      return
    }
    toast({
      title: i18n.t('workspace:createElement.toastGvlCreated'),
      description: i18n.t('workspace:createElement.toastGvlCreatedDesc', { name: data.name }),
      variant: 'default',
    })
    closeContainer((prev) => !prev)
    setIsOpen(false)
  }

  const handleCreateHmi: SubmitHandler<CreateHmiFormProps> = (data) => {
    const kind = target === 'hmi-widget' ? 'widget' : 'screen'
    const created = createHmi(kind, data.name)
    if (!created.ok) {
      hmiSetError('name', { type: 'already-exists', message: created.message })
      toast({
        title:
          kind === 'screen'
            ? i18n.t('workspace:createElement.toastScreenNotCreated')
            : i18n.t('workspace:createElement.toastWidgetNotCreated'),
        description: created.message ?? i18n.t('workspace:createElement.toastNameNotUsable'),
        variant: 'fail',
      })
      return
    }
    closeContainer((prev) => !prev)
    setIsOpen(false)
  }

  const handleCancelCreateElement = () => {
    closeContainer((prev) => !prev)
    setIsOpen(false)
  }

  const handleCreateDatatype: SubmitHandler<CreateDataTypeFormProps> = (data) => {
    // Name and derivation only: `datatypeActions.create` builds the datatype itself
    // through `createDatatypeObject`, so any seed passed here would be discarded.
    const created = createDatatype({ name: data.name, derivation: data.derivation })
    if (!created.ok) {
      // The refusal is often about a POU or a global variable list, not another data
      // type, so the reason has to reach the user — the form used to close on failure
      // with nothing created and nothing said.
      datatypeSetError('name', { type: 'already-exists', message: created.message })
      toast({
        title: i18n.t('workspace:createElement.toastInvalidDataType'),
        description: created.message ?? i18n.t('workspace:createElement.toastInvalidDataTypeDesc'),
        variant: 'fail',
      })
      return
    }
    closeContainer((prev) => !prev)
    setIsOpen(false)
  }

  const handleCreateServer: SubmitHandler<CreateServerFormProps> = (data) => {
    const result = createServer({ name: data.name, protocol: data.protocol })
    if (!result.ok) {
      serverSetError('name', { type: 'already-exists', message: result.message })
      toast({
        title: i18n.t('workspace:createElement.toastServerNotCreated'),
        description: result.message ?? i18n.t('workspace:createElement.toastServerNotCreatedDesc'),
        variant: 'fail',
      })
      return
    }
    toast({
      title: i18n.t('workspace:createElement.toastServerCreated'),
      description: i18n.t('workspace:createElement.toastServerCreatedDesc'),
      variant: 'default',
    })
    closeContainer((prev) => !prev)
    setIsOpen(false)
  }

  const handleCreateRemoteDevice: SubmitHandler<CreateRemoteDeviceFormProps> = (data) => {
    const result = createRemoteDevice({ name: data.name, protocol: data.protocol })
    if (!result.ok) {
      remoteDeviceSetError('name', { type: 'already-exists', message: result.message })
      toast({
        title: i18n.t('workspace:createElement.toastRemoteDeviceNotCreated'),
        description: result.message ?? i18n.t('workspace:createElement.toastRemoteDeviceNotCreatedDesc'),
        variant: 'fail',
      })
      return
    }
    toast({
      title: i18n.t('workspace:createElement.toastRemoteDeviceCreated'),
      description: i18n.t('workspace:createElement.toastRemoteDeviceCreatedDesc'),
      variant: 'default',
    })
    closeContainer((prev) => !prev)
    setIsOpen(false)
  }

  const handleMouseEnter = () => {
    setIsOpen(true)
  }

  return (
    <Popover.Root open={isOpen} onOpenChange={setIsOpen}>
      <Popover.Trigger
        onMouseEnter={handleMouseEnter}
        id={`create-${target}-trigger`}
        data-testid={`create-${target}`}
        className='group rounded-md focus:bg-neutral-100 dark:focus:bg-neutral-900'
      >
        <div
          id={`create-${target}-trigger-container`}
          className='relative flex h-7 w-full cursor-pointer  items-center justify-between gap-[6px] rounded-md px-[6px] py-[2px] hover:bg-neutral-100 group-aria-[expanded=true]:bg-neutral-100 group-data-[state=open]:bg-neutral-100 dark:hover:bg-neutral-900 dark:group-aria-[expanded=true]:bg-neutral-900 dark:group-data-[state=open]:bg-neutral-900'
        >
          {CreatePouSources[target]}
          <p className='my-[2px] flex-1 whitespace-nowrap text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'>
            {label}
          </p>
          <ArrowIcon size='md' direction='right' />
        </div>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content id={`create-${target}-content`} sideOffset={14} alignOffset={-7} align='start' side='right'>
          <div
            id='data-type-card-root'
            className='box flex h-fit w-[225px] flex-col gap-3 rounded-lg bg-white px-3 pb-3 pt-2 dark:bg-neutral-950'
          >
            {target === 'data-type' ? (
              <>
                <div
                  id='data-type-card-label-container'
                  className='flex h-8 w-full flex-col items-center justify-between'
                >
                  <div className='flex w-full select-none items-center gap-2'>
                    {CreatePouSources[target]}
                    <p className='my-[2px] flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'>
                      {i18n.t(TARGET_LABEL_KEYS[target])}
                    </p>
                  </div>
                  <div className='h-[1px] w-full bg-neutral-200 dark:!bg-neutral-850' />
                </div>
                <div id='pou-card-form'>
                  <form
                    onSubmit={handleSubmitDatatype(handleCreateDatatype)}
                    className='flex h-fit w-full select-none flex-col gap-3'
                  >
                    <div id='data-type-name-form-container' className='flex w-full flex-col'>
                      <label
                        id='data-type-name-label'
                        htmlFor='data-type-name'
                        className='flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'
                      >
                        {i18n.t('workspace:createElement.dataTypeNameLabel')}
                        {datatypeErrors.name?.type === 'required' && <span className='text-red-500'>*</span>}
                      </label>
                      <InputWithRef
                        {...datatypeRegister('name', {
                          required: true,
                          minLength: 3,
                        })}
                        id='data-type-name'
                        type='text'
                        placeholder={i18n.t('workspace:createElement.dataTypeNamePlaceholder')}
                        className='mb-1 mt-[6px] h-[30px] w-full rounded-md border border-neutral-100 bg-white px-2 py-2 text-cp-sm font-medium text-neutral-850 outline-none dark:border-brand-medium-dark dark:bg-neutral-950 dark:text-neutral-300'
                      />
                      {datatypeErrors.name?.type === 'already-exists' && (
                        <span className='flex-1 text-start font-caption text-cp-xs font-normal text-red-500 opacity-65'>
                          {/* The store's reason when it gave one — it names the POU or list
                              actually in the way, which the generic wording cannot. */}
                          * {datatypeErrors.name.message ?? i18n.t('workspace:createElement.nameAlreadyExists')}
                        </span>
                      )}
                      {!datatypeErrors.name && (
                        <span className='flex-1 text-start font-caption text-cp-xs font-normal text-neutral-1000 opacity-65 dark:text-neutral-300'>
                          {i18n.t('workspace:createElement.camelHint')}
                        </span>
                      )}
                    </div>
                    <div id='data-type-derivation-form-container' className='flex w-full flex-col gap-[6px] '>
                      <label
                        id='data-type-language-label'
                        htmlFor='data-type-language'
                        className='my-[2px] flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'
                      >
                        {i18n.t('workspace:createElement.derivationLabel')}
                        {datatypeErrors.derivation && <span className='text-red-500'>*</span>}
                      </label>
                      <Controller
                        name='derivation'
                        control={datatypeControl}
                        rules={{ required: true }}
                        render={({ field: { value, onChange } }) => {
                          return (
                            <Select value={value} onValueChange={onChange}>
                              <SelectTrigger
                                withIndicator
                                aria-label='data-type-derivation'
                                placeholder={i18n.t('workspace:createElement.derivationPlaceholder')}
                                className='flex h-[30px] w-full items-center justify-between gap-1 rounded-md border border-neutral-100 bg-white px-2 py-1 font-caption text-cp-sm font-medium text-neutral-850 outline-none dark:border-brand-medium-dark dark:bg-neutral-950 dark:text-neutral-300'
                              />
                              <SelectContent
                                className='box h-fit w-[--radix-select-trigger-width] overflow-hidden rounded-lg bg-white outline-none dark:bg-neutral-950'
                                sideOffset={5}
                                alignOffset={5}
                                position='popper'
                                align='center'
                                side='bottom'
                              >
                                {DatatypeDerivationSources.map((derivation) => {
                                  return (
                                    <SelectItem
                                      key={derivation.value}
                                      className='flex w-full cursor-pointer items-center px-2 py-[9px] outline-none hover:bg-neutral-100 focus:bg-neutral-100 dark:hover:bg-neutral-900 dark:focus:bg-neutral-900'
                                      value={derivation.value.toLocaleLowerCase()}
                                    >
                                      <span className='flex items-center gap-2 font-caption text-cp-sm font-medium text-neutral-850 dark:text-neutral-300'>
                                        {derivation.icon} <span>{derivation.value}</span>
                                      </span>
                                    </SelectItem>
                                  )
                                })}
                              </SelectContent>
                            </Select>
                          )
                        }}
                      />
                    </div>
                    <div id='form-button-container' className='flex w-full justify-between'>
                      <Popover.Close asChild>
                        <button
                          type='button'
                          className='h-7 w-[88px] rounded-md bg-neutral-100 font-caption text-cp-sm font-medium  !text-neutral-1000 hover:bg-neutral-200 dark:bg-white dark:hover:bg-neutral-100'
                          onClick={handleCancelCreateElement}
                        >
                          {i18n.t('workspace:createElement.cancel')}
                        </button>
                      </Popover.Close>
                      <button
                        type='submit'
                        className={cn(
                          'h-7 w-[88px] rounded-md bg-brand font-caption text-cp-sm font-medium !text-white hover:bg-brand-medium-dark focus:bg-brand-medium',
                        )}
                      >
                        {i18n.t('workspace:createElement.create')}
                      </button>
                    </div>
                  </form>
                </div>
              </>
            ) : target === 'hmi-screen' || target === 'hmi-widget' ? (
              <>
                <div id='hmi-card-label-container' className='flex h-8 w-full flex-col items-center justify-between'>
                  <div className='flex w-full select-none items-center gap-2'>
                    {CreatePouSources[target]}
                    <p className='my-[2px] flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'>
                      {label}
                    </p>
                  </div>
                  <div className='h-[1px] w-full bg-neutral-200 dark:!bg-neutral-850' />
                </div>
                <div id='hmi-card-form'>
                  <form
                    onSubmit={handleSubmitHmi(handleCreateHmi)}
                    className='flex h-fit w-full select-none flex-col gap-3'
                  >
                    <div id='hmi-name-form-container' className='flex w-full flex-col'>
                      <label
                        id='hmi-name-label'
                        htmlFor='hmi-name'
                        className='flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'
                      >
                        {i18n.t('workspace:createElement.nameLabel')}
                        {hmiErrors.name?.type === 'required' && <span className='text-red-500'>*</span>}
                      </label>
                      <InputWithRef
                        {...hmiRegister('name', { required: true })}
                        id='hmi-name'
                        type='text'
                        placeholder={target === 'hmi-screen' ? 'Overview' : 'TankBadge'}
                        className='mb-1 mt-[6px] h-[30px] w-full rounded-md border border-neutral-100 bg-white px-2 py-2 text-cp-sm font-medium text-neutral-850 outline-none dark:border-brand-medium-dark dark:bg-neutral-950 dark:text-neutral-300'
                      />
                      {hmiErrors.name?.type === 'already-exists' && (
                        <span className='flex-1 text-start font-caption text-cp-xs font-normal text-red-500 opacity-65'>
                          * {hmiErrors.name.message ?? i18n.t('workspace:createElement.nameTaken')}
                        </span>
                      )}
                    </div>
                    <div id='form-button-container' className='flex w-full justify-between'>
                      <Popover.Close asChild>
                        <button
                          type='button'
                          className='h-7 w-[88px] rounded-md bg-neutral-100 font-caption text-cp-sm font-medium  !text-neutral-1000 hover:bg-neutral-200 dark:bg-white dark:hover:bg-neutral-100'
                          onClick={handleCancelCreateElement}
                        >
                          {i18n.t('workspace:createElement.cancel')}
                        </button>
                      </Popover.Close>
                      <button
                        type='submit'
                        className='h-7 w-[88px] rounded-md bg-brand font-caption text-cp-sm font-medium !text-white hover:bg-brand-medium-dark focus:bg-brand-medium'
                      >
                        {i18n.t('workspace:createElement.create')}
                      </button>
                    </div>
                  </form>
                </div>
              </>
            ) : target === 'global-variable-list' ? (
              <>
                <div
                  id='global-variable-list-card-label-container'
                  className='flex h-8 w-full flex-col items-center justify-between'
                >
                  <div className='flex w-full select-none items-center gap-2'>
                    {CreatePouSources[target]}
                    <p className='my-[2px] flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'>
                      {i18n.t('workspace:createElement.labels.globalVariableList')}
                    </p>
                  </div>
                  <div className='h-[1px] w-full bg-neutral-200 dark:!bg-neutral-850' />
                </div>
                <div id='global-variable-list-card-form'>
                  <form
                    onSubmit={handleSubmitGlobalVariableList(handleCreateGlobalVariableList)}
                    className='flex h-fit w-full select-none flex-col gap-3'
                  >
                    <div id='global-variable-list-name-form-container' className='flex w-full flex-col'>
                      <label
                        id='global-variable-list-name-label'
                        htmlFor='global-variable-list-name'
                        className='flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'
                      >
                        {i18n.t('workspace:createElement.nameLabel')}
                        {globalVariableListErrors.name?.type === 'required' && <span className='text-red-500'>*</span>}
                      </label>
                      <InputWithRef
                        {...globalVariableListRegister('name', { required: true })}
                        id='global-variable-list-name'
                        type='text'
                        placeholder='GVL'
                        className='mb-1 mt-[6px] h-[30px] w-full rounded-md border border-neutral-100 bg-white px-2 py-2 text-cp-sm font-medium text-neutral-850 outline-none dark:border-brand-medium-dark dark:bg-neutral-950 dark:text-neutral-300'
                      />
                      {globalVariableListErrors.name?.type === 'already-exists' ? (
                        <span className='flex-1 text-start font-caption text-cp-xs font-normal text-red-500 opacity-65'>
                          {/* The store's reason when it gave one — it names the POU or data type
                              actually in the way, which the generic wording cannot. */}
                          *{' '}
                          {globalVariableListErrors.name.message ??
                            i18n.t('workspace:createElement.gvlAlreadyExists')}
                        </span>
                      ) : (
                        <span className='flex-1 text-start font-caption text-cp-xs font-normal text-neutral-1000 opacity-65 dark:text-neutral-300'>
                          {i18n.t('workspace:createElement.gvlHint', { name: '<name>' })}
                        </span>
                      )}
                    </div>
                    <div id='form-button-container' className='flex w-full justify-between'>
                      <Popover.Close asChild>
                        <button
                          type='button'
                          className='h-7 w-[88px] rounded-md bg-neutral-100 font-caption text-cp-sm font-medium  !text-neutral-1000 hover:bg-neutral-200 dark:bg-white dark:hover:bg-neutral-100'
                          onClick={handleCancelCreateElement}
                        >
                          {i18n.t('workspace:createElement.cancel')}
                        </button>
                      </Popover.Close>
                      <button
                        type='submit'
                        className={cn(
                          'h-7 w-[88px] rounded-md bg-brand font-caption text-cp-sm font-medium !text-white hover:bg-brand-medium-dark focus:bg-brand-medium',
                        )}
                      >
                        {i18n.t('workspace:createElement.create')}
                      </button>
                    </div>
                  </form>
                </div>
              </>
            ) : target === 'server' ? (
              <>
                <div id='server-card-label-container' className='flex h-8 w-full flex-col items-center justify-between'>
                  <div className='flex w-full select-none items-center gap-2'>
                    {CreatePouSources[target]}
                    <p className='my-[2px] flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'>
                      {i18n.t(TARGET_LABEL_KEYS[target])}
                    </p>
                  </div>
                  <div className='h-[1px] w-full bg-neutral-200 dark:!bg-neutral-850' />
                </div>
                {!(isRuntimeV4 || isSimulator || targetServesModbus) ? (
                  <div className='flex flex-col gap-2 py-2'>
                    <p className='text-sm text-neutral-700 dark:text-neutral-300'>
                      {i18n.t('workspace:createElement.serverOnlyV4')}
                    </p>
                    <p className='text-xs text-neutral-500 dark:text-neutral-400'>
                      {i18n.t('workspace:createElement.serverSelectV4')}
                    </p>
                  </div>
                ) : (
                  <div id='server-card-form'>
                    <form
                      onSubmit={handleSubmitServer(handleCreateServer)}
                      className='flex h-fit w-full select-none flex-col gap-3'
                    >
                      <div id='server-name-form-container' className='flex w-full flex-col'>
                        <label
                          id='server-name-label'
                          htmlFor='server-name'
                          className='flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'
                        >
                          {i18n.t('workspace:createElement.serverNameLabel')}
                          {serverErrors.name?.type === 'required' && <span className='text-red-500'>*</span>}
                        </label>
                        <InputWithRef
                          {...serverRegister('name', {
                            required: true,
                            minLength: 3,
                          })}
                          id='server-name'
                          type='text'
                          placeholder={i18n.t('workspace:createElement.serverNamePlaceholder')}
                          className='mb-1 mt-[6px] h-[30px] w-full rounded-md border border-neutral-100 bg-white px-2 py-2 text-cp-sm font-medium text-neutral-850 outline-none dark:border-brand-medium-dark dark:bg-neutral-950 dark:text-neutral-300'
                        />
                        {serverErrors.name?.type === 'already-exists' && (
                          <span className='flex-1 text-start font-caption text-cp-xs font-normal text-red-500 opacity-65'>
                            *{' '}
                            {serverErrors.name.message ?? i18n.t('workspace:createElement.serverNameExists')}
                          </span>
                        )}
                        <span className='flex-1 text-start font-caption text-cp-xs font-normal text-neutral-1000 opacity-65 dark:text-neutral-300'>
                          {i18n.t('workspace:createElement.minNameLength')}
                        </span>
                      </div>
                      <div id='server-protocol-form-container' className='flex w-full flex-col gap-[6px] '>
                        <label
                          id='server-protocol-label'
                          htmlFor='server-protocol'
                          className='my-[2px] flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'
                        >
                          {i18n.t('workspace:createElement.protocolLabel')}
                          {serverErrors.protocol && <span className='text-red-500'>*</span>}
                        </label>
                        <Controller
                          name='protocol'
                          control={serverControl}
                          rules={{ required: true }}
                          render={({ field: { value, onChange } }) => {
                            return (
                              <Select value={value} onValueChange={onChange}>
                                <SelectTrigger
                                  withIndicator
                                  aria-label='server-protocol'
                                  placeholder={i18n.t('workspace:createElement.protocolPlaceholder')}
                                  className='flex h-[30px] w-full items-center justify-between gap-1 rounded-md border border-neutral-100 bg-white px-2 py-1 font-caption text-cp-sm font-medium text-neutral-850 outline-none dark:border-brand-medium-dark dark:bg-neutral-950 dark:text-neutral-300'
                                />
                                <SelectContent
                                  className='box h-fit w-[--radix-select-trigger-width] overflow-hidden rounded-lg bg-white outline-none dark:bg-neutral-950'
                                  sideOffset={5}
                                  alignOffset={5}
                                  position='popper'
                                  align='center'
                                  side='bottom'
                                >
                                  {serverProtocolOptions.map((protocol) => {
                                    return (
                                      <SelectItem
                                        key={protocol.value}
                                        className={cn(
                                          protocol.disabled
                                            ? 'cursor-not-allowed opacity-50'
                                            : 'cursor-pointer hover:bg-neutral-100 focus:bg-neutral-100 dark:hover:bg-neutral-900 dark:focus:bg-neutral-900',
                                          'flex w-full items-center px-2 py-[9px] outline-none',
                                        )}
                                        value={protocol.value}
                                        disabled={protocol.disabled}
                                      >
                                        <span className='flex items-center gap-2 font-caption text-cp-sm font-medium text-neutral-850 dark:text-neutral-300'>
                                          {protocol.label}
                                        </span>
                                      </SelectItem>
                                    )
                                  })}
                                </SelectContent>
                              </Select>
                            )
                          }}
                        />
                      </div>
                      <div id='form-button-container' className='flex w-full justify-between'>
                        <Popover.Close asChild>
                          <button
                            type='button'
                            className='h-7 w-[88px] rounded-md bg-neutral-100 font-caption text-cp-sm font-medium  !text-neutral-1000 hover:bg-neutral-200 dark:bg-white dark:hover:bg-neutral-100'
                            onClick={handleCancelCreateElement}
                          >
                            {i18n.t('workspace:createElement.cancel')}
                          </button>
                        </Popover.Close>
                        <button
                          type='submit'
                          className={cn(
                            'h-7 w-[88px] rounded-md bg-brand font-caption text-cp-sm font-medium !text-white hover:bg-brand-medium-dark focus:bg-brand-medium',
                          )}
                        >
                          {i18n.t('workspace:createElement.create')}
                        </button>
                      </div>
                    </form>
                  </div>
                )}
              </>
            ) : target === 'remote-device' ? (
              <>
                <div
                  id='remote-device-card-label-container'
                  className='flex h-8 w-full flex-col items-center justify-between'
                >
                  <div className='flex w-full select-none items-center gap-2'>
                    {CreatePouSources[target]}
                    <p className='my-[2px] flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'>
                      {i18n.t('workspace:createElement.labels.remoteDevice')}
                    </p>
                  </div>
                  <div className='h-[1px] w-full bg-neutral-200 dark:!bg-neutral-850' />
                </div>
                {!targetHostsRemoteDevices ? (
                  <div className='flex flex-col gap-2 py-2'>
                    <p
                      data-testid='remote-device-unavailable'
                      className='text-sm text-neutral-700 dark:text-neutral-300'
                    >
                      {i18n.t('workspace:createElement.remoteDeviceUnavailable')}
                    </p>
                  </div>
                ) : (
                  <div id='remote-device-card-form'>
                    <form
                      onSubmit={handleSubmitRemoteDevice(handleCreateRemoteDevice)}
                      className='flex h-fit w-full select-none flex-col gap-3'
                    >
                      <div id='remote-device-name-form-container' className='flex w-full flex-col'>
                        <label
                          id='remote-device-name-label'
                          htmlFor='remote-device-name'
                          className='flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'
                        >
                          {i18n.t('workspace:createElement.deviceNameLabel')}
                          {remoteDeviceErrors.name?.type === 'required' && <span className='text-red-500'>*</span>}
                        </label>
                        <InputWithRef
                          {...remoteDeviceRegister('name', {
                            required: true,
                            minLength: 3,
                          })}
                          id='remote-device-name'
                          type='text'
                          placeholder={i18n.t('workspace:createElement.deviceNamePlaceholder')}
                          className='mb-1 mt-[6px] h-[30px] w-full rounded-md border border-neutral-100 bg-white px-2 py-2 text-cp-sm font-medium text-neutral-850 outline-none dark:border-brand-medium-dark dark:bg-neutral-950 dark:text-neutral-300'
                        />
                        {remoteDeviceErrors.name?.type === 'already-exists' && (
                          <span className='flex-1 text-start font-caption text-cp-xs font-normal text-red-500 opacity-65'>
                            * {remoteDeviceErrors.name.message ?? i18n.t('workspace:createElement.deviceNameExists')}
                          </span>
                        )}
                        <span className='flex-1 text-start font-caption text-cp-xs font-normal text-neutral-1000 opacity-65 dark:text-neutral-300'>
                          {i18n.t('workspace:createElement.minNameLength')}
                        </span>
                      </div>
                      <div id='remote-device-protocol-form-container' className='flex w-full flex-col gap-[6px] '>
                        <label
                          id='remote-device-protocol-label'
                          htmlFor='remote-device-protocol'
                          className='my-[2px] flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'
                        >
                          {i18n.t('workspace:createElement.protocolLabel')}
                          {remoteDeviceErrors.protocol && <span className='text-red-500'>*</span>}
                        </label>
                        <Controller
                          name='protocol'
                          control={remoteDeviceControl}
                          rules={{ required: true }}
                          render={({ field: { value, onChange } }) => {
                            return (
                              <Select value={value} onValueChange={onChange}>
                                <SelectTrigger
                                  withIndicator
                                  aria-label='remote-device-protocol'
                                  placeholder={i18n.t('workspace:createElement.protocolPlaceholder')}
                                  className='flex h-[30px] w-full items-center justify-between gap-1 rounded-md border border-neutral-100 bg-white px-2 py-1 font-caption text-cp-sm font-medium text-neutral-850 outline-none dark:border-brand-medium-dark dark:bg-neutral-950 dark:text-neutral-300'
                                />
                                <SelectContent
                                  className='box h-fit w-[--radix-select-trigger-width] overflow-hidden rounded-lg bg-white outline-none dark:bg-neutral-950'
                                  sideOffset={5}
                                  alignOffset={5}
                                  position='popper'
                                  align='center'
                                  side='bottom'
                                >
                                  {remoteDeviceProtocolOptions.map((protocol) => {
                                    return (
                                      <SelectItem
                                        key={protocol.value}
                                        className={cn(
                                          protocol.disabled
                                            ? 'cursor-not-allowed opacity-50'
                                            : 'cursor-pointer hover:bg-neutral-100 focus:bg-neutral-100 dark:hover:bg-neutral-900 dark:focus:bg-neutral-900',
                                          'flex w-full items-center px-2 py-[9px] outline-none',
                                        )}
                                        value={protocol.value}
                                        disabled={protocol.disabled}
                                      >
                                        <span className='flex items-center gap-2 font-caption text-cp-sm font-medium text-neutral-850 dark:text-neutral-300'>
                                          {protocol.label}
                                        </span>
                                      </SelectItem>
                                    )
                                  })}
                                </SelectContent>
                              </Select>
                            )
                          }}
                        />
                      </div>
                      <div id='form-button-container' className='flex w-full justify-between'>
                        <Popover.Close asChild>
                          <button
                            type='button'
                            className='h-7 w-[88px] rounded-md bg-neutral-100 font-caption text-cp-sm font-medium  !text-neutral-1000 hover:bg-neutral-200 dark:bg-white dark:hover:bg-neutral-100'
                            onClick={handleCancelCreateElement}
                          >
                            {i18n.t('workspace:createElement.cancel')}
                          </button>
                        </Popover.Close>
                        <button
                          type='submit'
                          className={cn(
                            'h-7 w-[88px] rounded-md bg-brand font-caption text-cp-sm font-medium !text-white hover:bg-brand-medium-dark focus:bg-brand-medium',
                          )}
                        >
                          {i18n.t('workspace:createElement.create')}
                        </button>
                      </div>
                    </form>
                  </div>
                )}
              </>
            ) : (
              <>
                <div id='pou-card-label-container' className='flex h-8 w-full flex-col items-center justify-between'>
                  <div className='flex w-full select-none items-center gap-2'>
                    {CreatePouSources[target]}
                    <p className='my-[2px] flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'>
                      {i18n.t(TARGET_LABEL_KEYS[target])}
                    </p>
                  </div>
                  <div className='h-[1px] w-full bg-neutral-200 dark:!bg-neutral-850' />
                </div>
                <div id='pou-card-form'>
                  <form
                    onSubmit={handleSubmitPou(handleCreatePou)}
                    className='flex h-fit w-full select-none flex-col gap-3'
                  >
                    <input type='hidden' {...pouRegister('type')} value={target} />
                    <div id='pou-name-form-container' className='flex w-full flex-col'>
                      <label
                        id='pou-name-label'
                        htmlFor='pou-name'
                        className='flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'
                      >
                        {i18n.t('workspace:createElement.pouNameLabel')}
                        {pouErrors.name?.type === 'required' && <span className='text-red-500'>*</span>}
                      </label>
                      <InputWithRef
                        {...pouRegister('name', {
                          required: i18n.t('workspace:createElement.nameRequired'),
                          validate: validatePouOrDataTypeName,
                        })}
                        id='pou-name'
                        type='text'
                        placeholder={i18n.t('workspace:createElement.pouNamePlaceholder')}
                        className='mb-1 mt-[6px] h-[30px] w-full rounded-md border border-neutral-100 bg-white px-2 py-2 text-cp-sm font-medium text-neutral-850 outline-none dark:border-brand-medium-dark dark:bg-neutral-950 dark:text-neutral-300'
                      />
                      {pouErrors.name?.type === 'already-exists' && (
                        <span className='flex-1 text-start font-caption text-cp-xs font-normal text-red-500 opacity-65'>
                          * {pouErrors.name.message ?? i18n.t('workspace:createElement.pouNameExists')}
                        </span>
                      )}
                      {pouErrors.name?.type === 'validate' && (
                        <span className='flex-1 text-start font-caption text-cp-xs font-normal text-red-500 opacity-65'>
                          * {pouErrors.name.message}
                        </span>
                      )}
                      {pouErrors.name?.type === 'required' && (
                        <span className='flex-1 text-start font-caption text-cp-xs font-normal text-red-500 opacity-65'>
                          * {pouErrors.name.message}
                        </span>
                      )}
                      {!pouErrors.name && (
                        <span className='flex-1 text-start font-caption text-cp-xs font-normal text-neutral-1000 opacity-65 dark:text-neutral-300'>
                          {i18n.t('workspace:createElement.camelHint')}
                        </span>
                      )}
                    </div>
                    <div id='pou-language-form-container' className='flex w-full flex-col gap-[6px] '>
                      <label
                        id='pou-language-label'
                        htmlFor='pou-language'
                        className='my-[2px] flex-1 text-start font-caption text-xs font-normal text-neutral-1000 dark:text-neutral-300'
                      >
                        {i18n.t('workspace:createElement.languageLabel')}
                        {pouErrors.language && <span className='text-red-500'>*</span>}
                      </label>
                      <Controller
                        name='language'
                        control={pouControl}
                        rules={{ required: true }}
                        render={({ field: { value, onChange } }) => {
                          return (
                            <Select value={value} onValueChange={onChange}>
                              <SelectTrigger
                                withIndicator
                                aria-label='pou-language'
                                placeholder={i18n.t('workspace:createElement.languagePlaceholder')}
                                className='flex h-[30px] w-full items-center justify-between gap-1 rounded-md border border-neutral-100 bg-white px-2 py-1 font-caption text-cp-sm font-medium text-neutral-850 outline-none dark:border-brand-medium-dark dark:bg-neutral-950 dark:text-neutral-300'
                              />
                              <SelectContent
                                className='box h-fit w-[--radix-select-trigger-width] overflow-hidden rounded-lg bg-white outline-none dark:bg-neutral-950'
                                sideOffset={5}
                                alignOffset={5}
                                position='popper'
                                align='center'
                                side='bottom'
                              >
                                {PouLanguageSources.filter((lang) => {
                                  if (target === 'function-block') return true
                                  return lang.value !== 'Python' && lang.value !== 'C/C++'
                                }).map((lang) => {
                                  const isPythonBlockedForArduino =
                                    lang.value === 'Python' && isArduinoTarget && !isSimulator
                                  const isDisabled = !!BlockedLanguagesStyles[lang.value] || isPythonBlockedForArduino

                                  return (
                                    <SelectItem
                                      key={lang.value}
                                      disabled={isDisabled}
                                      className={cn(
                                        BlockedLanguagesStyles[lang.value],
                                        getBlockedLanguageStyle(isPythonBlockedForArduino),
                                        'flex w-full cursor-pointer items-center px-2 py-[9px] outline-none hover:bg-neutral-100 focus:bg-neutral-100 dark:hover:bg-neutral-900 dark:focus:bg-neutral-900',
                                      )}
                                      value={ConvertToLangShortenedFormat(lang.value)}
                                    >
                                      <span className='flex items-center gap-2 font-caption text-cp-sm font-medium text-neutral-850 dark:text-neutral-300'>
                                        {lang.icon} <span>{lang.value}</span>
                                      </span>
                                    </SelectItem>
                                  )
                                })}
                              </SelectContent>
                            </Select>
                          )
                        }}
                      />
                    </div>
                    <div id='form-button-container' className='flex w-full justify-between'>
                      <Popover.Close asChild>
                        <button
                          type='button'
                          className='h-7 w-[88px] rounded-md bg-neutral-100 font-caption text-cp-sm font-medium  !text-neutral-1000 hover:bg-neutral-200 dark:bg-white dark:hover:bg-neutral-100'
                          onClick={handleCancelCreateElement}
                        >
                          {i18n.t('workspace:createElement.cancel')}
                        </button>
                      </Popover.Close>
                      <button
                        type='submit'
                        className={cn(
                          'h-7 w-[88px] rounded-md bg-brand font-caption text-cp-sm font-medium !text-white hover:bg-brand-medium-dark focus:bg-brand-medium',
                        )}
                      >
                        {i18n.t('workspace:createElement.create')}
                      </button>
                    </div>
                  </form>
                </div>
              </>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

export { ElementCard }
